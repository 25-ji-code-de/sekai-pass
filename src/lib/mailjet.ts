// SPDX-License-Identifier: Apache-2.0

export type VerificationEmail = {
  from: { name: string; email: string };
  to: string;
  subject: string;
  text: string;
  html?: string;
};

class EmailSendError extends Error {
  code: string;
  httpStatus?: number;
  constructor(code: string, httpStatus?: number) {
    super(code);
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

function statusError(status: number): EmailSendError {
  if (status === 429) return new EmailSendError('E_MAILJET_RATE_LIMITED');
  if (status === 402) return new EmailSendError('E_MAILJET_QUOTA_EXCEEDED');
  if ([400, 401, 403, 409, 422].includes(status)) return new EmailSendError('E_MAILJET_CONFIGURATION');
  return new EmailSendError('E_MAILJET_UNAVAILABLE', status);
}

type MailjetResult = {
  Messages?: {
    Status?: unknown;
    Errors?: { StatusCode?: unknown }[];
    To?: { Email?: unknown; MessageID?: unknown; MessageHref?: unknown }[];
  }[];
};

/** Returns the accepted message ID. Only the delivery report proves delivery. */
export async function sendVerificationEmail(apiKey: string, secretKey: string, message: VerificationEmail): Promise<string> {
  let response: Response;
  try {
    response = await fetch('https://api.mailjet.com/v3.1/send', {
      method: 'POST',
      // Workers supports only follow/manual. Manual keeps credentials from
      // following a redirect; the non-2xx response is rejected below.
      redirect: 'manual',
      headers: {
        Authorization: `Basic ${btoa(`${apiKey}:${secretKey}`)}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        Messages: [{
          From: { Email: message.from.email, Name: message.from.name },
          To: [{ Email: message.to }],
          Subject: message.subject,
          TextPart: message.text,
          ...(message.html ? { HTMLPart: message.html } : {}),
          TrackClicks: 'disabled',
          TrackOpens: 'disabled',
          CustomID: crypto.randomUUID(),
        }],
      }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    // Transport errors may include credentials or request content.
    const name = error instanceof Error ? error.name : '';
    throw new EmailSendError(name === 'TimeoutError' || name === 'AbortError' ? 'E_MAILJET_TIMEOUT'
      : name === 'InvalidCharacterError' ? 'E_MAILJET_INVALID_CREDENTIALS' : 'E_MAILJET_NETWORK_ERROR');
  }
  if (!response.ok) throw statusError(response.status);
  const result = await response.json<MailjetResult>().catch(() => null);
  if (![200, 201].includes(response.status) || !Array.isArray(result?.Messages) || result.Messages.length !== 1) {
    throw new EmailSendError('E_MAILJET_INVALID_RESPONSE');
  }
  const sent = result.Messages[0];
  if (sent?.Status === 'error') {
    const status = Array.isArray(sent.Errors) ? sent.Errors.find(error => typeof error?.StatusCode === 'number')?.StatusCode : undefined;
    throw typeof status === 'number' ? statusError(status) : new EmailSendError('E_MAILJET_INVALID_RESPONSE');
  }
  if (sent?.Status !== 'success' || (sent.Errors !== undefined && (!Array.isArray(sent.Errors) || sent.Errors.length !== 0))
    || !Array.isArray(sent.To) || sent.To.length !== 1) {
    throw new EmailSendError('E_MAILJET_INVALID_RESPONSE');
  }
  const recipient = sent.To[0];
  if (typeof recipient?.Email !== 'string' || recipient.Email.toLowerCase() !== message.to.toLowerCase()) {
    throw new EmailSendError('E_MAILJET_INVALID_RESPONSE');
  }
  // Mailjet IDs can exceed JS integer precision. Extract the exact digits from
  // its URL string, but never follow a provider-supplied URL with credentials.
  const hrefId = typeof recipient.MessageHref === 'string'
    ? /^https:\/\/api\.mailjet\.com\/v3\/(?:REST\/)?message\/([1-9][0-9]{0,19})$/.exec(recipient.MessageHref)?.[1]
    : undefined;
  const numericId = typeof recipient.MessageID === 'number' && Number.isSafeInteger(recipient.MessageID) && recipient.MessageID > 0
    ? String(recipient.MessageID) : undefined;
  if ((recipient.MessageHref !== undefined && !hrefId) || (hrefId && numericId && hrefId !== numericId)) {
    throw new EmailSendError('E_MAILJET_INVALID_RESPONSE');
  }
  const id = hrefId || numericId;
  if (!id) throw new EmailSendError('E_MAILJET_INVALID_RESPONSE');
  return id;
}
