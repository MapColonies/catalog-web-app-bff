import { createHash, randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';
import type { AxiosResponse } from 'axios';
import FormData from 'form-data';
import { inject, singleton } from 'tsyringe';
import {
  type BasemapLayerInput as RestBasemapLayerInput,
  type BasemapWriteInput as RestBasemapWriteInput,
  type ImageMimeType,
  sniffImageMimeType,
} from '@map-colonies/app-shared';
import { generateBasemapId as getBasemapId } from '@map-colonies/app-shared/node';
import { Logger } from '@map-colonies/js-logger';
import { ProductType, Domain as RestDomain } from '@map-colonies/types';
import { StatusCodes } from 'http-status-codes';
import {
  Basemap,
  BasemapInput,
  BasemapLayerInput,
  BasemapLayerSourceInput,
  BasemapThumbnail,
  BasemapThumbnailInput,
  SourceType,
} from '../../graphql/basemap';
import { Domain } from '../../graphql/domain';
import { requestExecutor, stringifyObject } from '../../utils';
import { Services } from '../constants';
import { IConfig, IContext, IService } from '../interfaces';

type RestLayerSource = RestBasemapLayerInput['source'];

interface ILayersHolder {
  layers: { id: string; source: unknown }[];
}

const KNOWN_PRODUCT_TYPES = new Set<string>(Object.values(ProductType));
const THUMBNAIL_UPLOAD_PATH = 'basemaps/thumbnails';
const EXTENSION_BY_MIME_TYPE: Record<ImageMimeType, string> = {
  'image/png': 'png',
  'image/webp': 'webp',
};
// eslint-disable-next-line @typescript-eslint/no-magic-numbers
const DEFAULT_UPLOAD_MAX_SIZE_BYTES = 2 * 1024 * 1024;
const DATA_URL_BASE64_PATTERN = /^data:[^,]*;base64,(.*)$/s;
const THUMBNAIL_VERSION_PARAM = 'v';
const THUMBNAIL_VERSION_LENGTH = 16;

function thumbnailVersion(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex').slice(0, THUMBNAIL_VERSION_LENGTH);
}

function toManagedThumbnailPath(url: string, dataServiceUrl: string): string | undefined {
  const prefix = `${dataServiceUrl}/pvc/files/${THUMBNAIL_UPLOAD_PATH}/`;
  if (!url.startsWith(prefix)) {
    return undefined;
  }
  const fileName = url.slice(prefix.length).split('#')[0].split('?')[0];
  if (fileName.length === 0 || fileName.includes('/') || fileName === '.' || fileName === '..') {
    return undefined;
  }
  return `${THUMBNAIL_UPLOAD_PATH}/${decodeURIComponent(fileName)}`;
}

function isThumbnailOf(path: string, basemapId: string): boolean {
  const fileName = path.slice(`${THUMBNAIL_UPLOAD_PATH}/`.length);
  return Object.values(EXTENSION_BY_MIME_TYPE).some((extension) => fileName === `${basemapId}.${extension}`);
}

function toFilePathParam(path: string): string {
  return path
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

function withVersionParam(url: string, version: string): string {
  const separator = url.includes('?') ? '&' : '?';
  return `${url}${separator}${THUMBNAIL_VERSION_PARAM}=${version}`;
}

@singleton()
export class BasemapManager {
  private readonly service: IService;
  private readonly dataService: IService;
  private readonly uploadMaxSizeBytes: number;

  public constructor(@inject(Services.CONFIG) private readonly config: IConfig, @inject(Services.LOGGER) private readonly logger: Logger) {
    this.service = this.config.get('basemapService');
    this.dataService = this.config.get('dataService');
    const configuredMaxSize = Number(this.config.get('uploadLimits.maxSizeBytes'));
    this.uploadMaxSizeBytes = Number.isFinite(configuredMaxSize) && configuredMaxSize > 0 ? configuredMaxSize : DEFAULT_UPLOAD_MAX_SIZE_BYTES;
  }

  public get maxUploadSizeBytes(): number {
    return this.uploadMaxSizeBytes;
  }

  public async getBasemaps(ctx: IContext): Promise<Basemap[]> {
    this.logger.info('[BasemapManager][getBasemaps]');
    const res = await requestExecutor({ url: `${this.service.url}/basemaps`, exposureType: this.service.exposureType }, 'GET', {}, ctx);
    return (res.data as Basemap[]).map((basemap) => this.withRepresentableProductTypes(basemap));
  }

  public async getBasemap(id: string, ctx: IContext): Promise<Basemap> {
    this.logger.info(`[BasemapManager][getBasemap] id: ${id}`);
    const res = await requestExecutor(
      { url: `${this.service.url}/basemaps/${encodeURIComponent(id)}`, exposureType: this.service.exposureType },
      'GET',
      {},
      ctx
    );
    return this.withRepresentableProductTypes(res.data as Basemap);
  }

  public async createBasemap(input: BasemapInput, ctx: IContext): Promise<Basemap> {
    this.logger.info(`[BasemapManager][createBasemap] ${stringifyObject({ name: input.name })}`);
    const layers = input.layers.map((layer) => this.toRestLayer(layer));
    const id = getBasemapId(layers);
    if (await this.basemapExists(id, ctx)) {
      throw new Error(
        `a basemap with the same set of layer sources already exists (id "${id}") - basemap ids are derived from their layers, so update that basemap instead of creating a duplicate`
      );
    }
    const thumbnail = await this.resolveThumbnail(input.thumbnail, ctx, id);
    const body = this.toRestWriteInput({ ...input, thumbnail }, layers);
    const uploaded = thumbnail.url === input.thumbnail.url ? undefined : thumbnail.url;

    try {
      const res = await requestExecutor(
        { url: `${this.service.url}/basemaps`, exposureType: this.service.exposureType },
        'POST',
        { data: body },
        ctx
      );
      return this.withRepresentableProductTypes(res.data as Basemap);
    } catch (error) {
      await this.deleteThumbnailIfUnreferenced(uploaded, ctx, `create of basemap "${id}" failed`);
      throw error;
    }
  }

  public async updateBasemap(id: string, input: BasemapInput, ctx: IContext): Promise<Basemap> {
    this.logger.info(`[BasemapManager][updateBasemap] id: ${id}, ${stringifyObject({ name: input.name })}`);
    const layers = input.layers.map((layer) => this.toRestLayer(layer));
    const nextId = getBasemapId(layers);
    const previousUrl = await this.readThumbnailUrl(id, ctx);
    const thumbnail = await this.resolveThumbnailForUpdate(input.thumbnail, id, nextId, ctx);
    const body = this.toRestWriteInput({ ...input, thumbnail }, layers);

    const previousPath = toManagedThumbnailPath(previousUrl ?? '', this.dataService.url);
    const nextPath = toManagedThumbnailPath(thumbnail.url, this.dataService.url);
    const movedToAnotherFile = previousPath !== undefined && previousPath !== nextPath;
    const uploaded = thumbnail.url === input.thumbnail.url ? undefined : thumbnail.url;
    const uploadedANewFile = uploaded !== undefined && nextPath !== undefined && nextPath !== previousPath;

    try {
      const res = await requestExecutor(
        { url: `${this.service.url}/basemaps/${encodeURIComponent(id)}`, exposureType: this.service.exposureType },
        'PUT',
        { data: body },
        ctx
      );
      if (movedToAnotherFile) {
        await this.deleteThumbnailIfUnreferenced(previousUrl, ctx, `basemap "${id}" updated to a new thumbnail file`);
      }
      return this.withRepresentableProductTypes(res.data as Basemap);
    } catch (error) {
      if (uploadedANewFile) {
        await this.deleteThumbnailIfUnreferenced(uploaded, ctx, `update of basemap "${id}" failed`);
      }
      throw error;
    }
  }

  public async deleteBasemap(id: string, ctx: IContext): Promise<string> {
    this.logger.info(`[BasemapManager][deleteBasemap] id: ${id}`);
    const thumbnailUrl = await this.readThumbnailUrl(id, ctx);

    try {
      await requestExecutor(
        { url: `${this.service.url}/basemaps/${encodeURIComponent(id)}`, exposureType: this.service.exposureType },
        'DELETE',
        {},
        ctx
      );
    } catch (error) {
      if (await this.basemapIsGone(id, ctx)) {
        await this.deleteThumbnailIfUnreferenced(thumbnailUrl, ctx, `delete of basemap "${id}" reported an error but succeeded`);
      }
      throw error;
    }

    await this.deleteThumbnailIfUnreferenced(thumbnailUrl, ctx, `basemap "${id}" deleted`);
    return 'ok';
  }

  public async streamBasemapExport(id: string, ctx: IContext): Promise<AxiosResponse<Readable>> {
    this.logger.info(`[BasemapManager][streamBasemapExport] id: ${id}`);
    return requestExecutor(
      { url: `${this.service.url}/basemaps/${encodeURIComponent(id)}/export`, exposureType: this.service.exposureType },
      'GET',
      { responseType: 'stream', headers: { 'x-client-response-type': 'stream' } },
      ctx
    ) as Promise<AxiosResponse<Readable>>;
  }

  public async streamBasemapImportValidation(
    packageStream: Readable,
    contentType: string,
    contentLength: number | undefined,
    ctx: IContext
  ): Promise<Basemap> {
    this.logger.info(`[BasemapManager][streamBasemapImportValidation] contentLength: ${contentLength ?? 'unknown'}`);
    const headers: Record<string, string> = { 'content-type': contentType };
    if (contentLength !== undefined) {
      headers['content-length'] = String(contentLength);
    }

    const res = await requestExecutor(
      { url: `${this.service.url}/basemaps/import/validate`, exposureType: this.service.exposureType },
      'POST',
      { data: packageStream, headers, maxBodyLength: Infinity, maxContentLength: Infinity },
      ctx
    );
    return this.withRepresentableProductTypes(res.data as Basemap);
  }

  public async uploadBasemapThumbnail(thumbnailBase64: string, ctx: IContext): Promise<BasemapThumbnail> {
    return this.uploadThumbnailBytes(Buffer.from(thumbnailBase64, 'base64'), ctx);
  }

  private async deleteThumbnailIfUnreferenced(url: string | undefined, ctx: IContext, reason: string): Promise<void> {
    if (url === undefined) {
      return;
    }
    const path = toManagedThumbnailPath(url, this.dataService.url);
    if (path === undefined) {
      this.logger.debug(`[BasemapManager][cleanup] ${reason}: "${url}" is not a managed thumbnail - left alone`);
      return;
    }

    try {
      const referencedBy = await this.findBasemapsReferencing(path, ctx);
      if (referencedBy.length > 0) {
        this.logger.info(`[BasemapManager][cleanup] ${reason}: "${path}" is still used by basemap(s) ${referencedBy.join(', ')} - kept`);
        return;
      }

      await requestExecutor(
        { url: `${this.dataService.url}/pvc/files/${toFilePathParam(path)}`, exposureType: this.dataService.exposureType },
        'DELETE',
        {},
        ctx
      );
      this.logger.info(`[BasemapManager][cleanup] ${reason}: deleted "${path}"`);
    } catch (error) {
      this.logger.error(`[BasemapManager][cleanup] ${reason}: failed to delete "${path}" - leaving it on the pvc: ${String(error)}`);
    }
  }

  private async findBasemapsReferencing(path: string, ctx: IContext): Promise<string[]> {
    const res = await requestExecutor({ url: `${this.service.url}/basemaps`, exposureType: this.service.exposureType }, 'GET', {}, ctx);
    return (res.data as { id: string; thumbnail?: { url?: string } }[])
      .filter((basemap) => toManagedThumbnailPath(basemap.thumbnail?.url ?? '', this.dataService.url) === path)
      .map((basemap) => basemap.id);
  }

  private async readThumbnailUrl(id: string, ctx: IContext): Promise<string | undefined> {
    try {
      const res = await requestExecutor(
        { url: `${this.service.url}/basemaps/${encodeURIComponent(id)}`, exposureType: this.service.exposureType },
        'GET',
        {},
        ctx
      );
      return (res.data as { thumbnail?: { url?: string } }).thumbnail?.url;
    } catch (error) {
      this.logger.warn(`[BasemapManager][cleanup] could not read the current thumbnail of basemap "${id}": ${String(error)}`);
      return undefined;
    }
  }

  private async basemapIsGone(id: string, ctx: IContext): Promise<boolean> {
    try {
      return !(await this.basemapExists(id, ctx));
    } catch (error) {
      this.logger.warn(`[BasemapManager][cleanup] could not confirm whether basemap "${id}" still exists: ${String(error)}`);
      return false;
    }
  }

  private async basemapExists(id: string, ctx: IContext): Promise<boolean> {
    try {
      await requestExecutor(
        { url: `${this.service.url}/basemaps/${encodeURIComponent(id)}`, exposureType: this.service.exposureType },
        'GET',
        {},
        ctx
      );
      return true;
    } catch (error) {
      if ((error as { response?: { status?: number } }).response?.status === StatusCodes.NOT_FOUND) {
        return false;
      }
      throw error;
    }
  }

  private async resolveThumbnailForUpdate(
    thumbnail: BasemapThumbnailInput,
    currentId: string,
    nextId: string,
    ctx: IContext
  ): Promise<BasemapThumbnailInput> {
    const path = toManagedThumbnailPath(thumbnail.url, this.dataService.url);
    const keptFileCarriesTheOldId = path !== undefined && isThumbnailOf(path, currentId);
    const writesAFileNamedAfterTheNewId = DATA_URL_BASE64_PATTERN.test(thumbnail.url) || keptFileCarriesTheOldId;

    if (nextId !== currentId && writesAFileNamedAfterTheNewId) {
      await this.assertDerivedIdIsFree(currentId, nextId, ctx);
    }
    if (nextId !== currentId && keptFileCarriesTheOldId) {
      return this.copyThumbnailTo(thumbnail.url, nextId, ctx);
    }
    return this.resolveThumbnail(thumbnail, ctx, nextId);
  }

  private async assertDerivedIdIsFree(currentId: string, nextId: string, ctx: IContext): Promise<void> {
    if (await this.basemapExists(nextId, ctx)) {
      throw new Error(
        `another basemap already has the set of layer sources this update would give basemap "${currentId}" (id "${nextId}") - basemap ids are derived from their layers, so edit or delete that basemap first`
      );
    }
  }

  private async copyThumbnailTo(url: string, basemapId: string, ctx: IContext): Promise<BasemapThumbnailInput> {
    const res = await requestExecutor({ url, exposureType: this.dataService.exposureType }, 'GET', { responseType: 'arraybuffer' }, ctx);
    const copied = await this.uploadThumbnailBytes(Buffer.from(res.data as ArrayBuffer), ctx, basemapId);
    this.logger.info(`[BasemapManager][updateBasemap] copied the kept thumbnail "${url}" to "${copied.url}"`);
    return { url: copied.url };
  }

  private async resolveThumbnail(thumbnail: BasemapThumbnailInput, ctx: IContext, basemapId?: string): Promise<BasemapThumbnailInput> {
    const dataUrlMatch = DATA_URL_BASE64_PATTERN.exec(thumbnail.url);
    if (!dataUrlMatch) {
      return thumbnail;
    }
    const hosted = await this.uploadThumbnailBytes(Buffer.from(dataUrlMatch[1], 'base64'), ctx, basemapId);
    return { url: hosted.url };
  }

  private async uploadThumbnailBytes(buffer: Buffer, ctx: IContext, basemapId?: string): Promise<BasemapThumbnail> {
    if (buffer.length > this.uploadMaxSizeBytes) {
      throw new Error(`the thumbnail exceeds the maximum allowed size of ${this.uploadMaxSizeBytes} bytes`);
    }
    const mimeType = sniffImageMimeType(buffer);
    if (mimeType === undefined) {
      throw new Error('the uploaded file is not a valid PNG or WebP image');
    }

    const fileName = `${basemapId ?? randomUUID()}.${EXTENSION_BY_MIME_TYPE[mimeType]}`;
    const form = new FormData();
    form.append('file', buffer, { filename: fileName, contentType: mimeType });

    await requestExecutor(
      { url: `${this.dataService.url}/pvc/upload?path=${encodeURIComponent(THUMBNAIL_UPLOAD_PATH)}`, exposureType: this.dataService.exposureType },
      'POST',
      { data: form, headers: form.getHeaders() },
      ctx
    );

    const url = `${this.dataService.url}/pvc/files/${THUMBNAIL_UPLOAD_PATH}/${fileName}`;
    return { url: basemapId === undefined ? url : withVersionParam(url, thumbnailVersion(buffer)) };
  }

  private toRestWriteInput(
    input: BasemapInput,
    layers: RestBasemapLayerInput[] = input.layers.map((layer) => this.toRestLayer(layer))
  ): RestBasemapWriteInput {
    return {
      name: input.name,
      thumbnail: input.thumbnail,
      isCurrent: input.isCurrent,
      isForPreview: input.isForPreview,
      layers,
    };
  }

  private toRestLayer(layer: BasemapLayerInput): RestBasemapLayerInput {
    return {
      id: layer.id,
      order: layer.order,
      opacity: layer.opacity,
      shouldBeUsedInModelDraping: layer.shouldBeUsedInModelDraping,
      source: this.toRestLayerSource(layer.source),
    };
  }

  private toRestLayerSource(source: BasemapLayerSourceInput): RestLayerSource {
    switch (source.type) {
      case SourceType.CATALOG_RESOURCE:
        if (source.domain !== Domain.RASTER) {
          throw new Error(
            `BasemapLayerSourceInput of type CATALOG_RESOURCE has unsupported domain "${String(source.domain)}" - only RASTER is supported`
          );
        }
        if (source.uniqueness === undefined) {
          throw new Error('BasemapLayerSourceInput of type CATALOG_RESOURCE is missing uniqueness');
        }
        return {
          type: 'CATALOG_RESOURCE',
          domain: RestDomain.RASTER,
          uniqueness: { productId: source.uniqueness.productId, productType: source.uniqueness.productType },
        };
      case SourceType.EXTERNAL:
        if (source.details === undefined) {
          throw new Error('BasemapLayerSourceInput of type EXTERNAL is missing details');
        }
        return {
          type: 'EXTERNAL',
          details: {
            protocol: source.details.protocol,
            name: source.details.name,
            url: source.details.url,
            extras: source.details.extras ?? undefined,
          },
        };
      /* istanbul ignore next */
      default:
        throw new Error(`unknown BasemapLayerSourceInput type "${String(source.type)}"`);
    }
  }

  private withRepresentableProductTypes<T extends ILayersHolder>(holder: T): T {
    return {
      ...holder,
      layers: holder.layers.map((layer) => {
        const source = layer.source as { type?: unknown; uniqueness?: { productType: string } };
        const productType = source.uniqueness?.productType;
        if (source.type === SourceType.CATALOG_RESOURCE && typeof productType === 'string' && !KNOWN_PRODUCT_TYPES.has(productType)) {
          this.logger.warn(`[BasemapManager] layer "${layer.id}" has an unknown productType "${productType}"`);
        }
        return layer;
      }),
    };
  }
}
