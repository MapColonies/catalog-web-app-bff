import 'reflect-metadata';
import { PassThrough, Readable } from 'node:stream';
import { StatusCodes } from 'http-status-codes';
import { container } from 'tsyringe';
import { BasemapManager } from '../../../src/common/basemap-manager/basemap-manager';
import { Services } from '../../../src/common/constants';
import { StorageExplorerManager } from '../../../src/common/storage-explorer-manager/storage-explorer-manager';
import { StreamingController } from '../../../src/streaming/streamingController';

const MULTIPART_CONTENT_TYPE = 'multipart/form-data; boundary=----formBoundary';
const REVIEWED_BASEMAP = {
  id: 'DUMMY',
  name: 'imported',
  isCurrent: false,
  isForPreview: false,
  thumbnail: { url: 'data:image/png;base64,aW1n' },
  layers: [],
};

interface ResponseDouble {
  statusCode: number;
  readonly body: Buffer;
  status: (code: number) => ResponseDouble;
  send: (payload: unknown) => ResponseDouble;
  json: (payload: unknown) => ResponseDouble;
}

function responseDouble(): ResponseDouble {
  const chunks: Buffer[] = [];
  const res = {
    statusCode: StatusCodes.OK,
    status(code: number): ResponseDouble {
      res.statusCode = code;
      return res;
    },
    send(payload: unknown): ResponseDouble {
      chunks.push(Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload)));
      return res;
    },
    json(payload: unknown): ResponseDouble {
      return res.send(payload);
    },
  } as ResponseDouble;
  Object.defineProperty(res, 'body', { get: () => Buffer.concat(chunks) });
  return res;
}

function requestDouble(body: Buffer | Buffer[], headers: Record<string, string | undefined>): PassThrough {
  const req = new PassThrough();
  req.on('error', () => undefined);
  Object.assign(req, { headers });
  const parts = Array.isArray(body) ? body : [body];
  setImmediate(() => {
    parts.forEach((part) => req.write(part));
    req.end();
  });
  return req;
}

async function drainStream(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

const streamBasemapImportValidation = jest.fn();
const mockLogger = { info: jest.fn(), debug: jest.fn(), error: jest.fn(), warn: jest.fn() };

describe('StreamingController#postBasemapImportValidation', () => {
  let controller: StreamingController;

  beforeEach(() => {
    jest.clearAllMocks();
    container.register(Services.LOGGER, { useValue: mockLogger });
    container.register(StorageExplorerManager, { useValue: {} as unknown as StorageExplorerManager });
    container.register(BasemapManager, {
      useValue: { streamBasemapImportValidation } as unknown as BasemapManager,
    });
    controller = new StreamingController();
  });

  it('streams the multipart body upstream untouched and answers with the reviewed basemap', async () => {
    const multipartBody = Buffer.from('------formBoundary\r\npackage bytes\r\n------formBoundary--');
    let forwarded: Buffer | undefined;
    streamBasemapImportValidation.mockImplementationOnce(async (stream: Readable) => {
      forwarded = await drainStream(stream);
      return REVIEWED_BASEMAP;
    });
    const req = requestDouble(multipartBody, { 'content-type': MULTIPART_CONTENT_TYPE, 'content-length': String(multipartBody.byteLength) });
    const res = responseDouble();

    await controller.postBasemapImportValidation(req as never, res as never);

    expect(res.statusCode).toBe(StatusCodes.OK);
    expect(JSON.parse(res.body.toString())).toEqual(REVIEWED_BASEMAP);
    expect(forwarded).toEqual(multipartBody);
  });

  it('passes the client content-type (boundary included), the declared length and the request headers upstream', async () => {
    const multipartBody = Buffer.from('tiny');
    streamBasemapImportValidation.mockImplementationOnce(async (stream: Readable) => {
      await drainStream(stream);
      return REVIEWED_BASEMAP;
    });
    const headers = { 'content-type': MULTIPART_CONTENT_TYPE, 'content-length': String(multipartBody.byteLength), cookie: 'session=abc' };
    const req = requestDouble(multipartBody, headers);

    await controller.postBasemapImportValidation(req as never, responseDouble() as never);

    const call = streamBasemapImportValidation.mock.calls[0] as [Readable, string, number | undefined, unknown];
    expect(call[1]).toBe(MULTIPART_CONTENT_TYPE);
    expect(call[2]).toBe(multipartBody.byteLength);
    expect(call[3]).toEqual({ requestHeaders: headers });
  });

  it('rejects a body that is not multipart, without calling basemap-management', async () => {
    const req = requestDouble(Buffer.from('{"fileBase64":"..."}'), { 'content-type': 'application/json' });
    const res = responseDouble();

    await controller.postBasemapImportValidation(req as never, res as never);

    expect(res.statusCode).toBe(StatusCodes.UNSUPPORTED_MEDIA_TYPE);
    expect(streamBasemapImportValidation).not.toHaveBeenCalled();
  });

  it("answers with basemap-management's own status and message when the package is invalid", async () => {
    streamBasemapImportValidation.mockRejectedValueOnce({
      isAxiosError: true,
      message: 'Request failed with status code 400',
      response: { status: StatusCodes.BAD_REQUEST, data: { message: 'the package is not a valid ZIP archive' } },
    });
    const req = requestDouble(Buffer.from('corrupt'), { 'content-type': MULTIPART_CONTENT_TYPE });
    const res = responseDouble();

    await controller.postBasemapImportValidation(req as never, res as never);

    expect(res.statusCode).toBe(StatusCodes.BAD_REQUEST);
    expect(JSON.parse(res.body.toString())).toEqual({ message: 'the package is not a valid ZIP archive' });
  });

  it("passes on basemap-management's 413, keeping it authoritative over the package size", async () => {
    streamBasemapImportValidation.mockRejectedValueOnce({
      isAxiosError: true,
      message: 'Request failed with status code 413',
      response: { status: StatusCodes.REQUEST_TOO_LONG, data: { message: 'File too large' } },
    });
    const req = requestDouble(Buffer.from('big enough upstream'), { 'content-type': MULTIPART_CONTENT_TYPE });
    const res = responseDouble();

    await controller.postBasemapImportValidation(req as never, res as never);

    expect(res.statusCode).toBe(StatusCodes.REQUEST_TOO_LONG);
    expect(JSON.parse(res.body.toString())).toEqual({ message: 'File too large' });
  });

  it('forwards a package of any size: the limit is basemap-management\u2019s to enforce, not this one\u2019s', async () => {
    const big = Buffer.alloc(1024 * 1024);
    let forwardedBytes = 0;
    streamBasemapImportValidation.mockImplementationOnce(async (stream: Readable) => {
      forwardedBytes = (await drainStream(stream)).byteLength;
      return REVIEWED_BASEMAP;
    });
    const req = requestDouble(big, { 'content-type': MULTIPART_CONTENT_TYPE, 'content-length': String(big.byteLength) });
    const res = responseDouble();

    await controller.postBasemapImportValidation(req as never, res as never);

    expect(res.statusCode).toBe(StatusCodes.OK);
    expect(forwardedBytes).toBe(big.byteLength);
  });

  it('throws away the rest of a rejected upload instead of letting it pile up in the relay', async () => {
    streamBasemapImportValidation.mockRejectedValueOnce({
      isAxiosError: true,
      message: 'Request failed with status code 413',
      response: { status: StatusCodes.REQUEST_TOO_LONG, data: { message: 'File too large' } },
    });
    const req = requestDouble(Buffer.alloc(1024), { 'content-type': MULTIPART_CONTENT_TYPE });

    await controller.postBasemapImportValidation(req as never, responseDouble() as never);

    expect(req.destroyed).toBe(false);
    expect(req.readableFlowing).toBe(true);
  });

  it('answers 500 when the upstream call fails for a reason that is not an HTTP response', async () => {
    streamBasemapImportValidation.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    const req = requestDouble(Buffer.from('zip'), { 'content-type': MULTIPART_CONTENT_TYPE });
    const res = responseDouble();

    await controller.postBasemapImportValidation(req as never, res as never);

    expect(res.statusCode).toBe(StatusCodes.INTERNAL_SERVER_ERROR);
    expect(JSON.parse(res.body.toString())).toEqual({ message: 'Internal server error' });
  });
});
