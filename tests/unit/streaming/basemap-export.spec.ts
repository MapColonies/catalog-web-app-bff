import 'reflect-metadata';
import { PassThrough, Readable } from 'node:stream';
import { AxiosResponse } from 'axios';
import { StatusCodes } from 'http-status-codes';
import { container } from 'tsyringe';
import { BasemapManager } from '../../../src/common/basemap-manager/basemap-manager';
import { Services } from '../../../src/common/constants';
import { StorageExplorerManager } from '../../../src/common/storage-explorer-manager/storage-explorer-manager';
import { StreamingController } from '../../../src/streaming/streamingController';

const ZIP_BYTES = Buffer.from('PK\u0003\u0004 pretend this is a basemap package');
const UPSTREAM_DISPOSITION = `attachment; filename="World Imagery.zip"; filename*=UTF-8''World%20Imagery.zip`;

interface ResponseDouble extends PassThrough {
  statusCode: number;
  headers: Record<string, string>;
  readonly body: Buffer;
  setHeader: (name: string, value: string) => ResponseDouble;
  status: (code: number) => ResponseDouble;
  send: (payload: unknown) => ResponseDouble;
}

function responseDouble(): ResponseDouble {
  const chunks: Buffer[] = [];
  const res = new PassThrough() as ResponseDouble;
  res.on('data', (chunk: Buffer) => chunks.push(chunk));
  // A real response surfaces a transport failure to express, not to node's unhandled-'error' path.
  res.on('error', () => undefined);
  res.headers = {};
  res.statusCode = StatusCodes.OK;
  res.setHeader = (name: string, value: string): ResponseDouble => {
    res.headers[name.toLowerCase()] = String(value);
    return res;
  };
  res.status = (code: number): ResponseDouble => {
    res.statusCode = code;
    return res;
  };
  res.send = (payload: unknown): ResponseDouble => {
    chunks.push(Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload)));
    return res;
  };
  Object.defineProperty(res, 'body', { get: () => Buffer.concat(chunks) });
  return res;
}

async function finished(res: ResponseDouble): Promise<void> {
  await new Promise<void>((resolve) => res.on('finish', resolve));
}

const streamBasemapExport = jest.fn<Promise<AxiosResponse>, [string, unknown]>();
const mockLogger = { info: jest.fn(), debug: jest.fn(), error: jest.fn(), warn: jest.fn() };

describe('StreamingController#getBasemapExport', () => {
  let controller: StreamingController;

  beforeEach(() => {
    jest.clearAllMocks();
    container.register(Services.LOGGER, { useValue: mockLogger });
    container.register(StorageExplorerManager, { useValue: {} as unknown as StorageExplorerManager });
    container.register(BasemapManager, { useValue: { streamBasemapExport } as unknown as BasemapManager });
    controller = new StreamingController();
  });

  it('pipes the upstream ZIP through untouched and passes on the headers that describe the download', async () => {
    streamBasemapExport.mockResolvedValueOnce({
      data: Readable.from([ZIP_BYTES]),
      status: StatusCodes.OK,
      statusText: 'OK',
      headers: {
        'content-type': 'application/zip',
        'content-disposition': UPSTREAM_DISPOSITION,
        'content-length': String(ZIP_BYTES.byteLength),
      },
      config: {},
    } as AxiosResponse);
    const res = responseDouble();

    await controller.getBasemapExport({ params: { basemapId: 'b1' }, headers: {} } as never, res as never);
    await finished(res);

    expect(res.body).toEqual(ZIP_BYTES);
    expect(res.headers['content-type']).toBe('application/zip');
    expect(res.headers['content-disposition']).toBe(UPSTREAM_DISPOSITION);
    expect(res.headers['content-length']).toBe(String(ZIP_BYTES.byteLength));
    expect(streamBasemapExport).toHaveBeenCalledWith('b1', { requestHeaders: {} });
    expect(mockLogger.info).toHaveBeenCalledWith('[Streaming][getBasemapExport] exported id: b1');
  });

  it('forwards the incoming request headers, so authentication survives the proxy hop', async () => {
    streamBasemapExport.mockResolvedValueOnce({
      data: Readable.from([ZIP_BYTES]),
      status: StatusCodes.OK,
      statusText: 'OK',
      headers: {},
      config: {},
    } as AxiosResponse);
    const res = responseDouble();
    const requestHeaders = { cookie: 'session=abc', 'x-api-key': 'k' };

    await controller.getBasemapExport({ params: { basemapId: 'b1' }, headers: requestHeaders } as never, res as never);
    await finished(res);

    expect(streamBasemapExport).toHaveBeenCalledWith('b1', { requestHeaders });
  });

  it('falls back to application/zip when the upstream response carries no content type', async () => {
    streamBasemapExport.mockResolvedValueOnce({
      data: Readable.from([ZIP_BYTES]),
      status: StatusCodes.OK,
      statusText: 'OK',
      headers: { 'content-disposition': UPSTREAM_DISPOSITION },
      config: {},
    } as AxiosResponse);
    const res = responseDouble();

    await controller.getBasemapExport({ params: { basemapId: 'b1' }, headers: {} } as never, res as never);
    await finished(res);

    expect(res.headers['content-type']).toBe('application/zip');
  });

  it('does not pass on hop-by-hop or unrelated upstream headers', async () => {
    streamBasemapExport.mockResolvedValueOnce({
      data: Readable.from([ZIP_BYTES]),
      status: StatusCodes.OK,
      statusText: 'OK',
      headers: { 'content-type': 'application/zip', connection: 'keep-alive', 'transfer-encoding': 'chunked', server: 'basemap-management' },
      config: {},
    } as AxiosResponse);
    const res = responseDouble();

    await controller.getBasemapExport({ params: { basemapId: 'b1' }, headers: {} } as never, res as never);
    await finished(res);

    expect(Object.keys(res.headers)).toEqual(['content-type']);
  });

  it('answers with the upstream status and message when basemap-management rejects the export', async () => {
    streamBasemapExport.mockRejectedValueOnce({
      isAxiosError: true,
      message: 'Request failed with status code 404',
      response: { status: StatusCodes.NOT_FOUND, data: { message: 'basemap "nope" was not found' } },
    });
    const res = responseDouble();

    await controller.getBasemapExport({ params: { basemapId: 'nope' }, headers: {} } as never, res as never);

    expect(res.statusCode).toBe(StatusCodes.NOT_FOUND);
    expect(JSON.parse(res.body.toString())).toEqual({ message: 'basemap "nope" was not found' });
  });

  it('reads an upstream error body that arrived as a stream, because the request asked for one', async () => {
    streamBasemapExport.mockRejectedValueOnce({
      isAxiosError: true,
      message: 'Request failed with status code 502',
      response: { status: StatusCodes.BAD_GATEWAY, data: Readable.from([Buffer.from(JSON.stringify({ message: 'thumbnail unreachable' }))]) },
    });
    const res = responseDouble();

    await controller.getBasemapExport({ params: { basemapId: 'b1' }, headers: {} } as never, res as never);

    expect(res.statusCode).toBe(StatusCodes.BAD_GATEWAY);
    expect(JSON.parse(res.body.toString())).toEqual({ message: 'thumbnail unreachable' });
  });

  it('destroys the response when the upstream stream fails midway, so no truncated ZIP looks complete', async () => {
    const upstream = new PassThrough();
    streamBasemapExport.mockResolvedValueOnce({
      data: upstream,
      status: StatusCodes.OK,
      statusText: 'OK',
      headers: { 'content-type': 'application/zip' },
      config: {},
    } as AxiosResponse);
    const res = responseDouble();
    const destroy = jest.spyOn(res, 'destroy');

    await controller.getBasemapExport({ params: { basemapId: 'b1' }, headers: {} } as never, res as never);
    upstream.emit('error', new Error('connection reset'));

    expect(destroy).toHaveBeenCalledWith(expect.objectContaining({ message: 'connection reset' }));
  });
});
