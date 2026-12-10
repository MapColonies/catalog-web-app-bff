import 'reflect-metadata';
import { PassThrough, Readable } from 'node:stream';
import { StatusCodes } from 'http-status-codes';
import { container } from 'tsyringe';
import { BasemapManager } from '../../../src/common/basemap-manager/basemap-manager';
import { Services } from '../../../src/common/constants';
import { StorageExplorerManager } from '../../../src/common/storage-explorer-manager/storage-explorer-manager';
import { StreamingController } from '../../../src/streaming/streamingController';

const MAX_PACKAGE_SIZE_BYTES = 64;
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
      useValue: { streamBasemapImportValidation, maxUploadSizeBytes: MAX_PACKAGE_SIZE_BYTES } as unknown as BasemapManager,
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

  it('rejects an over-sized package on its declared length alone, before any byte is forwarded', async () => {
    const req = requestDouble(Buffer.alloc(MAX_PACKAGE_SIZE_BYTES + 1), {
      'content-type': MULTIPART_CONTENT_TYPE,
      'content-length': String(MAX_PACKAGE_SIZE_BYTES + 1),
    });
    const res = responseDouble();

    await controller.postBasemapImportValidation(req as never, res as never);

    expect(res.statusCode).toBe(StatusCodes.REQUEST_TOO_LONG);
    expect((JSON.parse(res.body.toString()) as { message: string }).message).toContain(String(MAX_PACKAGE_SIZE_BYTES));
    expect(streamBasemapImportValidation).not.toHaveBeenCalled();
  });

  it('cuts the upload off mid-stream when it outgrows the limit despite an absent content-length', async () => {
    streamBasemapImportValidation.mockImplementationOnce(async (stream: Readable) => drainStream(stream).then(() => REVIEWED_BASEMAP));
    const oversized = [Buffer.alloc(MAX_PACKAGE_SIZE_BYTES), Buffer.alloc(MAX_PACKAGE_SIZE_BYTES)];
    const req = requestDouble(oversized, { 'content-type': MULTIPART_CONTENT_TYPE });
    const res = responseDouble();

    await controller.postBasemapImportValidation(req as never, res as never);

    expect(res.statusCode).toBe(StatusCodes.REQUEST_TOO_LONG);
    expect((JSON.parse(res.body.toString()) as { message: string }).message).toContain(String(MAX_PACKAGE_SIZE_BYTES));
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

  it('answers 500 when the upstream call fails for a reason that is not an HTTP response', async () => {
    streamBasemapImportValidation.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    const req = requestDouble(Buffer.from('zip'), { 'content-type': MULTIPART_CONTENT_TYPE });
    const res = responseDouble();

    await controller.postBasemapImportValidation(req as never, res as never);

    expect(res.statusCode).toBe(StatusCodes.INTERNAL_SERVER_ERROR);
    expect(JSON.parse(res.body.toString())).toEqual({ message: 'Internal server error' });
  });
});
