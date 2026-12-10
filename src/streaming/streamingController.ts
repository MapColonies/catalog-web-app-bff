import { Readable, Stream, Transform } from 'stream';
import axios from 'axios';
import { Request, Response } from 'express';
import { StatusCodes } from 'http-status-codes';
import { container, injectable } from 'tsyringe';
import { Logger } from '@map-colonies/js-logger';
import { RecordType } from '@map-colonies/types';
import { BasemapManager } from '../common/basemap-manager/basemap-manager';
import { Services } from '../common/constants';
import { StorageExplorerManager } from '../common/storage-explorer-manager/storage-explorer-manager';
import { extractErrorMessage } from '../utils';

const FORWARDED_EXPORT_HEADERS = ['content-type', 'content-disposition', 'content-length'] as const;
const FALLBACK_EXPORT_CONTENT_TYPE = 'application/zip';
const MULTIPART_CONTENT_TYPE = 'multipart/form-data';

class PackageTooLargeError extends Error {
  public constructor(public readonly maxBytes: number) {
    super(`the import package exceeds the maximum allowed size of ${maxBytes} bytes`);
    this.name = 'PackageTooLargeError';
  }
}

function sizeLimitStream(maxBytes: number): Transform {
  let seenBytes = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback): void {
      seenBytes += chunk.length;
      if (seenBytes > maxBytes) {
        callback(new PackageTooLargeError(maxBytes));
        return;
      }
      callback(null, chunk);
    },
  });
}

@injectable()
export class StreamingController {
  private readonly logger: Logger;
  private readonly storageExplorerManager: StorageExplorerManager;
  private readonly basemapManager: BasemapManager;

  public constructor() {
    this.logger = container.resolve(Services.LOGGER);
    this.storageExplorerManager = container.resolve(StorageExplorerManager);
    this.basemapManager = container.resolve(BasemapManager);
  }

  public getBasemapExport = async (req: Request, res: Response): Promise<void> => {
    const { basemapId } = req.params;
    try {
      const ctx = { requestHeaders: req.headers };
      const response = await this.basemapManager.streamBasemapExport(basemapId, ctx);

      const upstreamHeaders = response.headers as Record<string, string | undefined>;
      FORWARDED_EXPORT_HEADERS.forEach((header) => {
        const value = upstreamHeaders[header];
        if (value !== undefined) {
          res.setHeader(header, value);
        }
      });
      if (upstreamHeaders['content-type'] === undefined) {
        res.setHeader('content-type', FALLBACK_EXPORT_CONTENT_TYPE);
      }

      response.data.on('error', (streamErr) => {
        this.logger.error('[Streaming][getBasemapExport][ERROR]: %s', streamErr.message);
        res.destroy(streamErr);
      });

      response.data.pipe(res);
    } catch (err) {
      this.logger.error(`[Streaming][getBasemapExport][ERROR] id: ${basemapId} ${extractErrorMessage(err)}`);
      await this.handleError(err, res);
    }
  };

  public postBasemapImportValidation = async (req: Request, res: Response): Promise<void> => {
    const maxBytes = this.basemapManager.maxUploadSizeBytes;
    const contentType = req.headers['content-type'];

    if (contentType?.toLowerCase().includes(MULTIPART_CONTENT_TYPE) !== true) {
      this.drain(req);
      res.status(StatusCodes.UNSUPPORTED_MEDIA_TYPE).send({ message: `basemap import expects a ${MULTIPART_CONTENT_TYPE} request body` });
      return;
    }

    const declaredLength = Number(req.headers['content-length']);
    const hasDeclaredLength = Number.isFinite(declaredLength) && declaredLength >= 0;
    if (hasDeclaredLength && declaredLength > maxBytes) {
      this.drain(req);
      res.status(StatusCodes.REQUEST_TOO_LONG).send({ message: new PackageTooLargeError(maxBytes).message });
      return;
    }

    const guard = sizeLimitStream(maxBytes);
    const limit = { exceeded: false };
    guard.on('error', (err) => {
      limit.exceeded = limit.exceeded || err instanceof PackageTooLargeError;
    });

    try {
      const ctx = { requestHeaders: req.headers };
      const basemap = await this.basemapManager.streamBasemapImportValidation(
        req.pipe(guard),
        contentType,
        hasDeclaredLength ? declaredLength : undefined,
        ctx
      );
      res.status(StatusCodes.OK).json(basemap);
    } catch (err) {
      this.logger.error(`[Streaming][postBasemapImportValidation][ERROR] ${extractErrorMessage(err)}`);
      if (limit.exceeded || err instanceof PackageTooLargeError) {
        this.drain(req);
        res.status(StatusCodes.REQUEST_TOO_LONG).send({ message: new PackageTooLargeError(maxBytes).message });
        return;
      }
      await this.handleError(err, res);
    }
  };

  public getZipShapefile = async (req: Request, res: Response): Promise<void> => {
    try {
      const { folder, name, type } = req.query;

      if (folder === undefined || name === undefined || type === undefined) {
        res.status(StatusCodes.BAD_REQUEST).send({ error: 'Missing query parameters' });
        return;
      }

      const ctx = { requestHeaders: req.headers };

      const response = await this.storageExplorerManager.getZipShapefile(
        {
          folder: folder as string,
          name: name as string,
          type: type as RecordType,
        },
        ctx
      );

      Object.entries(response.headers as Record<string, string>).forEach(([key, value]) => {
        res.setHeader(key, value);
      });

      response.data.on('error', (streamErr) => {
        this.logger.error('[Streaming][getZipShapefile][ERROR]: %s', streamErr.message);
        res.destroy(streamErr);
      });

      response.data.pipe(res);
    } catch (err) {
      this.logger.error(`[Streaming][getZipShapefile][ERROR] ${extractErrorMessage(err)}`);
      await this.handleError(err, res);
    }
  };

  public getStreamFile = async (req: Request, res: Response): Promise<void> => {
    try {
      const { path, type } = req.query;

      if (path === undefined || type === undefined) {
        res.status(StatusCodes.BAD_REQUEST).send({ error: 'Missing query parameters' });
        return;
      }

      const ctx = { requestHeaders: req.headers };

      const response = await this.storageExplorerManager.getStreamFile(
        {
          path: path as string,
          type: type as RecordType,
        },
        ctx
      );

      Object.entries(response.headers as Record<string, string>).forEach(([key, value]) => {
        res.setHeader(key, value);
      });

      response.data.on('error', (streamErr) => {
        this.logger.error('[Streaming][getStreamFile][ERROR]: %s', streamErr.message);
        res.destroy(streamErr);
      });

      response.data.pipe(res);
    } catch (err) {
      this.logger.error(`[Streaming][getStreamFile][ERROR] ${extractErrorMessage(err)}`);
      await this.handleError(err, res);
    }
  };

  public writeStreamFile = async (req: Request, res: Response): Promise<void> => {
    try {
      const { path, type } = req.query;
      const ctx = { requestHeaders: req.headers };

      if (path === undefined || type === undefined) {
        res.status(StatusCodes.BAD_REQUEST).send({ error: 'Missing query parameters' });
        return;
      }

      const response = await this.storageExplorerManager.writeStreamFile(
        {
          path: path as string,
          type: type as RecordType,
        },
        req,
        ctx
      );

      res.status(StatusCodes.CREATED).send(response.data);
    } catch (err) {
      this.logger.error(`[Streaming][writeStreamFile][ERROR] ${extractErrorMessage(err)}`);
      await this.handleError(err, res);
    }
  };

  private async handleError(err: unknown, res: Response): Promise<void> {
    if (axios.isAxiosError(err)) {
      const status = err.response?.status ?? StatusCodes.INTERNAL_SERVER_ERROR;
      const data: unknown = err.response?.data;
      let errorMessage: string = err.message;

      if (data !== undefined && this.isReadableStream(data)) {
        try {
          const chunks: Buffer[] = [];
          for await (const chunk of data) {
            chunks.push(chunk as Buffer);
          }
          const buffer = Buffer.concat(chunks);
          const parsed: Record<string, unknown> = JSON.parse(buffer.toString('utf-8')) as Record<string, unknown>;

          errorMessage = (parsed.message as string | undefined) ?? JSON.stringify(parsed);
        } catch (streamParseErr) {
          this.logger.error({ err: streamParseErr }, '[Streaming][parse][ERROR]');
          errorMessage = 'Unexpected response stream received';
        }
      } else if (typeof data === 'string') {
        try {
          const parsed: Record<string, unknown> = JSON.parse(data) as Record<string, unknown>;
          errorMessage = (parsed.message as string | undefined) ?? data;
        } catch {
          errorMessage = data;
        }
      } else if (typeof data === 'object' && data !== null) {
        errorMessage = (data as { message: string | undefined }).message ?? err.message;
      }

      res.status(status).send({ message: errorMessage });
    } else {
      res.status(StatusCodes.INTERNAL_SERVER_ERROR).send({ message: 'Internal server error' });
    }
  }

  private drain(req: Request): void {
    req.unpipe();
    req.resume();
  }

  private isReadableStream(obj: unknown): obj is Readable {
    return (
      typeof obj === 'object' &&
      obj !== null &&
      typeof (obj as Record<string, unknown>).pipe === 'function' &&
      typeof (obj as { [Symbol.asyncIterator]: () => AsyncIterator<unknown> })[Symbol.asyncIterator] === 'function'
    );
  }
}

export type GetStreamer = Stream;
