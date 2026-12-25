import Mail from 'nodemailer/lib/mailer';
import MailMessage from 'nodemailer/lib/mailer/mail-message';
import { detectMimeType } from 'nodemailer/lib/mime-funcs';
import { parseRemoteUrl, unwrapString } from './access-policy';

export interface RemoteAttachmentOptions {
  /** Fetch remote attachments through Nodemailer instead of substituting test content. */
  allowRemoteAttachments?: boolean;
  /** Supply bytes for HTTP(S) attachments. The default is an empty Buffer. */
  resolveRemoteAttachment?: (attachment: Readonly<Mail.Attachment>) => string | Buffer | Promise<string | Buffer>;
}

interface PreparedAttachments {
  original: Mail.Options;
  fixtures: Map<Mail.Attachment, { url: string; content: Buffer }>;
}

/** Name a file as Nodemailer does, from the URL as written. Leave out its host, credentials, query and fragment. */
function remoteFilename(source: string): string | undefined {
  const path = source.trim().replace(/^[^:]*:[\\/]*[^\\/?#]*/, '').replace(/[?#][^]*$/, '');
  return path.split(/[\\/]/).pop() || undefined;
}

/** Isolate content used for rendering from the attachment options recorded by the mock. */
export class MockAttachments {
  private readonly prepared = new WeakMap<object, PreparedAttachments>();

  constructor(private readonly options: RemoteAttachmentOptions, private readonly rendersContent: boolean) {}

  prepare<T>(mail: MailMessage<T>): Promise<void> | undefined {
    const attachments = mail.data.attachments;
    if (!attachments) return;
    const remote = attachments.flatMap((attachment) => {
      const source = unwrapString(attachment.path) || unwrapString(attachment.href);
      const url = parseRemoteUrl(source);
      return source && url ? [{ attachment, url, source }] : [];
    });
    if (!remote.length) return;
    if (mail.data.disableUrlAccess) return;
    if (this.options.allowRemoteAttachments) return;
    return this.substitute(mail, attachments, remote);
  }

  private async substitute<T>(mail: MailMessage<T>, attachments: Mail.Attachment[],
    remote: { attachment: Mail.Attachment; url: URL; source: string }[]): Promise<void> {
    const fixtures = this.prepared.get(mail)?.fixtures ?? new Map<Mail.Attachment, { url: string; content: Buffer }>();
    const replacements = new Map<Mail.Attachment, Mail.Attachment>();
    for (const { attachment, url, source } of remote) {
      // Plugins may edit the original descriptor after compilation. Reuse only the bytes for the same URL.
      let fixture = fixtures.get(attachment);
      if (fixture?.url !== url.href) {
        const content = this.rendersContent && this.options.resolveRemoteAttachment
          ? await this.options.resolveRemoteAttachment({ ...attachment }) : Buffer.alloc(0);
        fixture = { url: url.href, content: Buffer.from(content) };
        fixtures.set(attachment, fixture);
      }
      const replacement: Mail.Attachment = {
        ...attachment,
        filename: attachment.filename ?? remoteFilename(source),
        contentType: attachment.contentType || detectMimeType(attachment.filename || url.pathname),
        content: fixture.content,
      };
      // URL and encoding fields would make Nodemailer resolve or decode the fixture again.
      delete replacement.href;
      delete replacement.path;
      delete replacement.encoding;
      replacements.set(attachment, replacement);
    }
    this.prepared.set(mail, { original: mail.data, fixtures });
    mail.data = { ...mail.data,
      attachments: attachments.map((attachment) => replacements.get(attachment) ?? attachment) };
  }

  restore<T>(mail: MailMessage<T>): void {
    const prepared = this.prepared.get(mail);
    if (prepared) mail.data = prepared.original;
  }

  async forRendering<T>(mail: MailMessage<T>, json: boolean): Promise<MailMessage<T>> {
    const isolated = Object.assign(Object.create(Object.getPrototypeOf(mail)), mail) as MailMessage<T>;
    if (!json) return isolated;
    const prepared = this.prepared.get(mail);
    if (prepared) this.prepared.set(isolated, prepared);
    // Stream plugins may have changed JSON attachment data after MIME compilation.
    await this.prepare(isolated);
    if (isolated.data.attachments) {
      // JSONTransport resolves href first. Use the same path precedence as MIME.
      const attachments = isolated.data.attachments.map((attachment) => {
        if (!attachment.path || !attachment.href) return attachment;
        const copy = { ...attachment };
        delete copy.href;
        return copy;
      });
      isolated.data = { ...isolated.data, attachments };
    }
    return isolated;
  }
}
