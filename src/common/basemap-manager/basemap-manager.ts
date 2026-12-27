import { randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';
import type { AxiosResponse } from 'axios';
import FormData from 'form-data';
import { extension as extensionOfMediaType, lookup as lookupMediaType } from 'mime-types';
import { inject, singleton } from 'tsyringe';
import { type BasemapLayerInput as RestBasemapLayerInput, type BasemapWriteInput as RestBasemapWriteInput } from '@map-colonies/app-shared';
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
// eslint-disable-next-line @typescript-eslint/no-magic-numbers
const DEFAULT_UPLOAD_MAX_SIZE_BYTES = 2 * 1024 * 1024;
const DATA_URL_BASE64_PATTERN = /^data:(?<mediaType>[^;,]*)[^,]*;base64,(?<payload>.*)$/su;
const SVG_SUBTYPE = 'svg+xml';
const IMAGE_MEDIA_TYPE_PATTERN = /^image\/(?<subtype>[a-z0-9][a-z0-9.+-]*)$/u;

const SAFE_THUMBNAIL_FILE_NAME = /^[^/\\%\0]+$/;

function toManagedThumbnailPath(url: string, dataServiceUrl: string): string | undefined {
  const prefix = `${dataServiceUrl}/pvc/files/${THUMBNAIL_UPLOAD_PATH}/`;
  if (!url.startsWith(prefix)) {
    return undefined;
  }
  try {
    const fileName = decodeURIComponent(url.slice(prefix.length).split(/[?#]/)[0]);
    const isSafe = SAFE_THUMBNAIL_FILE_NAME.test(fileName) && fileName !== '.' && fileName !== '..';
    return isSafe ? `${THUMBNAIL_UPLOAD_PATH}/${fileName}` : undefined;
  } catch {
    return undefined;
  }
}

function isThumbnailOf(path: string, basemapId: string): boolean {
  const fileName = path.slice(`${THUMBNAIL_UPLOAD_PATH}/`.length);
  return fileNameExtension(fileName) !== undefined && fileName.slice(0, fileName.lastIndexOf('.')) === basemapId;
}

function fileNameExtension(fileName: string): string | undefined {
  const dotIndex = fileName.lastIndexOf('.');
  const extension = dotIndex > 0 ? fileName.slice(dotIndex + 1) : '';
  return extension.length > 0 ? extension : undefined;
}

function thumbnailFileExtension(mediaType: string): string {
  const subtype = IMAGE_MEDIA_TYPE_PATTERN.exec(mediaType.toLowerCase())?.groups?.subtype;
  if (subtype === undefined || subtype === SVG_SUBTYPE) {
    throw new Error(`the thumbnail must be an image other than SVG, but its media type is "${mediaType}"`);
  }
  const known = extensionOfMediaType(mediaType);
  return known === false ? subtype : known;
}

function describeBasemap(basemap: { name?: unknown }, fallback: string): string {
  return typeof basemap.name === 'string' && basemap.name.trim() !== '' ? `basemap "${basemap.name}"` : fallback;
}

function toFilePathParam(path: string): string {
  return path
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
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
    this.logger.info(
      `[BasemapManager][createBasemap] ${stringifyObject({ name: input.name, isCurrent: input.isCurrent, isForPreview: input.isForPreview })}`
    );
    const layers = input.layers.map((layer) => this.toRestLayer(layer));
    const id = getBasemapId(layers);
    const existing = await this.findBasemap(id, ctx);
    if (existing !== undefined) {
      this.logger.warn(`[BasemapManager][createBasemap] refused - a basemap with the same set of layer sources already exists, id: ${id}`);
      throw new Error(
        `${describeBasemap(existing, 'a basemap')} already has the same set of layer sources - update that basemap instead of creating a duplicate`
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
      const created = res.data as Basemap;
      this.logger.info(`[BasemapManager][createBasemap] created id: ${created.id}, ${stringifyObject({ name: created.name })}`);
      return this.withRepresentableProductTypes(created);
    } catch (error) {
      await this.deleteThumbnailIfUnreferenced(uploaded, ctx, `create of basemap "${id}" failed`);
      throw error;
    }
  }

  public async updateBasemap(id: string, input: BasemapInput, ctx: IContext): Promise<Basemap> {
    this.logger.info(
      `[BasemapManager][updateBasemap] id: ${id}, ${stringifyObject({
        name: input.name,
        isCurrent: input.isCurrent,
        isForPreview: input.isForPreview,
      })}`
    );
    const layers = input.layers.map((layer) => this.toRestLayer(layer));
    const nextId = getBasemapId(layers);
    const previousUrl = (await this.readCurrentBasemap(id, ctx))?.thumbnail.url;
    const thumbnail = await this.resolveThumbnailForUpdate(input, id, nextId, ctx);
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
      const updated = res.data as Basemap;
      this.logger.info(`[BasemapManager][updateBasemap] updated id: ${id}, ${stringifyObject({ newId: updated.id, name: updated.name })}`);
      if (movedToAnotherFile) {
        await this.deleteThumbnailIfUnreferenced(previousUrl, ctx, `basemap "${id}" updated to a new thumbnail file`);
      }
      return this.withRepresentableProductTypes(updated);
    } catch (error) {
      if (uploadedANewFile) {
        await this.deleteThumbnailIfUnreferenced(uploaded, ctx, `update of basemap "${id}" failed`);
      }
      throw error;
    }
  }

  public async deleteBasemap(id: string, ctx: IContext): Promise<string> {
    this.logger.info(`[BasemapManager][deleteBasemap] id: ${id}`);
    const current = await this.readCurrentBasemap(id, ctx);

    await requestExecutor(
      { url: `${this.service.url}/basemaps/${encodeURIComponent(id)}`, exposureType: this.service.exposureType },
      'DELETE',
      {},
      ctx
    );
    this.logger.info(`[BasemapManager][deleteBasemap] deleted id: ${id}, ${stringifyObject({ name: current?.name })}`);

    await this.deleteThumbnailIfUnreferenced(current?.thumbnail.url, ctx, `basemap "${id}" deleted`);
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
    const review = res.data as Basemap;
    this.logger.info(
      `[BasemapManager][streamBasemapImportValidation] validated ${stringifyObject({ name: review.name, layers: review.layers.length })}`
    );
    return this.withRepresentableProductTypes(review);
  }

  public async uploadBasemapThumbnail(thumbnailDataUrl: string, ctx: IContext): Promise<BasemapThumbnail> {
    const dataUrlMatch = DATA_URL_BASE64_PATTERN.exec(thumbnailDataUrl);
    if (!dataUrlMatch?.groups) {
      throw new Error('the thumbnail must be a base64 data URL, e.g. "data:image/jpeg;base64,..."');
    }
    const { mediaType, payload } = dataUrlMatch.groups;
    return this.uploadThumbnailBytes(Buffer.from(payload, 'base64'), thumbnailFileExtension(mediaType), ctx);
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

  private async readCurrentBasemap(id: string, ctx: IContext): Promise<Basemap | undefined> {
    try {
      const res = await requestExecutor(
        { url: `${this.service.url}/basemaps/${encodeURIComponent(id)}`, exposureType: this.service.exposureType },
        'GET',
        {},
        ctx
      );
      return res.data as Basemap;
    } catch (error) {
      this.logger.warn(`[BasemapManager][cleanup] could not read the current thumbnail of basemap "${id}": ${String(error)}`);
      return undefined;
    }
  }

  private async findBasemap(id: string, ctx: IContext): Promise<Basemap | undefined> {
    try {
      const res = await requestExecutor(
        { url: `${this.service.url}/basemaps/${encodeURIComponent(id)}`, exposureType: this.service.exposureType },
        'GET',
        {},
        ctx
      );
      return res.data as Basemap;
    } catch (error) {
      if ((error as { response?: { status?: number } }).response?.status === StatusCodes.NOT_FOUND) {
        return undefined;
      }
      throw error;
    }
  }

  private async resolveThumbnailForUpdate(input: BasemapInput, currentId: string, nextId: string, ctx: IContext): Promise<BasemapThumbnailInput> {
    const { thumbnail } = input;
    const path = toManagedThumbnailPath(thumbnail.url, this.dataService.url);
    const keptFileCarriesTheOldId = path !== undefined && isThumbnailOf(path, currentId);
    const writesAFileNamedAfterTheNewId = DATA_URL_BASE64_PATTERN.test(thumbnail.url) || keptFileCarriesTheOldId;

    if (nextId !== currentId && writesAFileNamedAfterTheNewId) {
      await this.assertDerivedIdIsFree(currentId, nextId, ctx);
    }
    if (nextId !== currentId && keptFileCarriesTheOldId) {
      return this.copyThumbnailTo(thumbnail.url, { id: nextId, name: input.name }, ctx);
    }
    return this.resolveThumbnail(thumbnail, ctx, nextId);
  }

  private async assertDerivedIdIsFree(currentId: string, nextId: string, ctx: IContext): Promise<void> {
    const occupant = await this.findBasemap(nextId, ctx);
    if (occupant !== undefined) {
      this.logger.warn(
        `[BasemapManager][updateBasemap] refused - another basemap already has the set of layer sources this update would give, id: ${currentId}, conflicting id: ${nextId}`
      );
      throw new Error(
        `${describeBasemap(
          occupant,
          'another basemap'
        )} already has the set of layer sources this update would give this basemap - edit or delete that basemap first`
      );
    }
  }

  private async copyThumbnailTo(url: string, basemap: Pick<Basemap, 'id' | 'name'>, ctx: IContext): Promise<BasemapThumbnailInput> {
    const res = await requestExecutor({ url, exposureType: this.dataService.exposureType }, 'GET', { responseType: 'arraybuffer' }, ctx);
    const sourcePath = toManagedThumbnailPath(url, this.dataService.url) ?? '';
    const extension = fileNameExtension(sourcePath.slice(`${THUMBNAIL_UPLOAD_PATH}/`.length));
    if (extension === undefined) {
      this.logger.error(`[BasemapManager][updateBasemap] cannot copy the thumbnail "${url}" to id: ${basemap.id} - its file name has no extension`);
      throw new Error(
        `cannot copy the thumbnail of ${describeBasemap(basemap, 'the basemap')} - its file name has no extension to keep the image format`
      );
    }
    const copied = await this.uploadThumbnailBytes(Buffer.from(res.data as ArrayBuffer), extension, ctx, basemap.id);
    this.logger.info(`[BasemapManager][updateBasemap] copied the kept thumbnail "${url}" to "${copied.url}"`);
    return { url: copied.url };
  }

  private async resolveThumbnail(thumbnail: BasemapThumbnailInput, ctx: IContext, basemapId?: string): Promise<BasemapThumbnailInput> {
    const dataUrlMatch = DATA_URL_BASE64_PATTERN.exec(thumbnail.url);
    if (!dataUrlMatch?.groups) {
      return thumbnail;
    }
    const { mediaType, payload } = dataUrlMatch.groups;
    const hosted = await this.uploadThumbnailBytes(Buffer.from(payload, 'base64'), thumbnailFileExtension(mediaType), ctx, basemapId);
    return { url: hosted.url };
  }

  private async uploadThumbnailBytes(buffer: Buffer, extension: string, ctx: IContext, basemapId?: string): Promise<BasemapThumbnail> {
    if (buffer.length > this.uploadMaxSizeBytes) {
      throw new Error(`the thumbnail exceeds the maximum allowed size of ${this.uploadMaxSizeBytes} bytes`);
    }
    if (buffer.length === 0) {
      throw new Error('the thumbnail is empty');
    }

    const fileName = `${basemapId ?? randomUUID()}.${extension}`;
    const form = new FormData();
    const mediaType = lookupMediaType(fileName);
    form.append('file', buffer, { filename: fileName, contentType: mediaType === false ? 'application/octet-stream' : mediaType });

    await requestExecutor(
      { url: `${this.dataService.url}/pvc/upload?path=${encodeURIComponent(THUMBNAIL_UPLOAD_PATH)}`, exposureType: this.dataService.exposureType },
      'POST',
      { data: form, headers: form.getHeaders() },
      ctx
    );

    return { url: `${this.dataService.url}/pvc/files/${THUMBNAIL_UPLOAD_PATH}/${fileName}` };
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
