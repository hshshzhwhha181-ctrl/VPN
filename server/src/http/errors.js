// Error carrying an HTTP status and the API error code/message pair.
export class HttpError extends Error {
  constructor(status, code, message, headers = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

export const notFound = () => new HttpError(404, 'not_found', 'Страница не найдена.');
