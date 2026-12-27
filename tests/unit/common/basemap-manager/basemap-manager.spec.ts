import { Readable } from 'node:stream';
import { AxiosRequestConfig, AxiosResponse } from 'axios';
import { Logger } from '@map-colonies/js-logger';
import { generateBasemapId as getBasemapId } from '@map-colonies/app-shared/node';
import { BasemapManager } from '../../../../src/common/basemap-manager/basemap-manager';
import { Basemap, BasemapInput, ResourceResolutionStatus, SourceType } from '../../../../src/graphql/basemap';
import { Domain } from '../../../../src/graphql/domain';
import { IConfig, IContext, IService } from '../../../../src/common/interfaces';
import { requestExecutor } from '../../../../src/utils';

jest.mock('../../../../src/utils', () => ({
  ...jest.requireActual('../../../../src/utils'),
  requestExecutor: jest.fn(),
}));

type RequestExecutorCall = [IService, string, AxiosRequestConfig, IContext];
const mockedRequestExecutor = requestExecutor as unknown as jest.Mock<Promise<AxiosResponse>, RequestExecutorCall>;

const SERVICE: IService = { url: 'http://basemap-api', exposureType: 'SERVICE' };
const DATA_SERVICE: IService = { url: 'http://data-service', exposureType: 'SERVICE' };
const UPLOAD_MAX_SIZE_BYTES = 2 * 1024 * 1024;
const MULTIPART_CONTENT_TYPE = 'multipart/form-data; boundary=----formBoundary';
const CTX: IContext = { requestHeaders: {} };

function configGet(key: string): unknown {
  if (key === 'dataService') {
    return DATA_SERVICE;
  }
  if (key === 'uploadLimits.maxSizeBytes') {
    return UPLOAD_MAX_SIZE_BYTES;
  }
  return SERVICE;
}

const mockConfig = { get: jest.fn(configGet) } as unknown as IConfig;
const mockLogger = { info: jest.fn(), debug: jest.fn(), error: jest.fn(), warn: jest.fn() } as unknown as Logger;

function axiosRes<T>(data: T, headers: Record<string, string> = {}): AxiosResponse<T> {
  return { data, status: 200, statusText: 'OK', headers, config: {} };
}

function mockIdIsFree(): void {
  mockedRequestExecutor.mockRejectedValueOnce({ response: { status: 404 } });
}

function mockCleanupDeletes(referencedBy: unknown[] = []): void {
  mockedRequestExecutor.mockResolvedValueOnce(axiosRes(referencedBy)); // list basemaps
  mockedRequestExecutor.mockResolvedValueOnce(axiosRes({ status: 'deleted' })); // DELETE /pvc/files/...
}

function mockCurrentThumbnail(url: string = HOSTED_THUMBNAIL.url): void {
  mockedRequestExecutor.mockResolvedValueOnce(axiosRes({ ...SAMPLE_BASEMAP, thumbnail: { url } }));
}

function imageBytes(byteLength = 32): Buffer {
  return Buffer.alloc(byteLength, 0xab);
}

const THUMBNAIL_BASE64 = imageBytes().toString('base64');

function dataUrl(mediaType: string, base64: string = THUMBNAIL_BASE64): string {
  return `data:${mediaType};base64,${base64}`;
}

function hostedThumbnailUrl(fileName: string): string {
  return `http://data-service/pvc/files/basemaps/thumbnails/${fileName}`;
}
const HOSTED_THUMBNAIL = { url: 'http://data-service/pvc/files/basemaps/thumbnails/existing.png' };

const SAMPLE_BASEMAP = { id: '1', name: 'basemap-1', layers: [] } as unknown as Basemap;

const DERIVED_SAMPLE_ID = getBasemapId([
  { source: { type: 'CATALOG_RESOURCE', uniqueness: { productId: 'prod-1', productType: 'OrthophotoHistory' } } },
  { source: { type: 'EXTERNAL', details: { url: 'http://tiles' } } },
]);

const SAMPLE_LAYERS = [
  {
    id: 'layer-1',
    order: 0,
    opacity: 1,
    source: { type: SourceType.CATALOG_RESOURCE, domain: Domain.RASTER, uniqueness: { productId: 'prod-1', productType: 'OrthophotoHistory' } },
  },
  {
    id: 'layer-2',
    order: 1,
    opacity: 0.5,
    source: { type: SourceType.EXTERNAL, details: { protocol: 'XYZ', name: 'osm', url: 'http://tiles' } },
  },
] as BasemapInput['layers'];

describe('BasemapManager', () => {
  let manager: BasemapManager;

  beforeEach(() => {
    jest.clearAllMocks();
    mockConfig.get = jest.fn(configGet) as unknown as IConfig['get'];
    manager = new BasemapManager(mockConfig, mockLogger);
  });

  describe('getBasemaps', () => {
    const RESOLVED_BASEMAP = {
      id: 'b1',
      name: 'resolved',
      layers: [
        {
          id: 'l1',
          order: 0,
          opacity: 1,
          source: {
            type: SourceType.CATALOG_RESOURCE,
            domain: Domain.RASTER,
            uniqueness: { productId: 'p', productType: 'Orthophoto' },
            status: ResourceResolutionStatus.RESOLVED,
            layer: { id: 'record-1', productId: 'p', productType: 'Orthophoto' },
            capabilities: { id: 'p-Orthophoto', style: [], format: ['image/png'], tileMatrixSet: [], url: [] },
          },
        },
      ],
    };

    it('GETs /basemaps from basemap-management and returns its resolution result unchanged', async () => {
      mockedRequestExecutor.mockResolvedValueOnce(axiosRes([RESOLVED_BASEMAP, SAMPLE_BASEMAP]));

      const result = await manager.getBasemaps(CTX);

      expect(result).toEqual([RESOLVED_BASEMAP, SAMPLE_BASEMAP]);
      expect(mockedRequestExecutor).toHaveBeenCalledTimes(1);
      expect(mockedRequestExecutor.mock.calls[0][0]).toEqual({ url: 'http://basemap-api/basemaps', exposureType: 'SERVICE' });
      expect(mockedRequestExecutor.mock.calls[0][1]).toBe('GET');
    });

    it('propagates upstream errors', async () => {
      mockedRequestExecutor.mockRejectedValueOnce(new Error('basemap-management unreachable'));

      await expect(manager.getBasemaps(CTX)).rejects.toThrow('basemap-management unreachable');
    });
  });

  describe('unknown productType in a returned catalog reference', () => {
    const catalogLayer = (productType: string | null): Record<string, unknown> => ({
      id: 'l1',
      order: 0,
      opacity: 1,
      source: {
        type: SourceType.CATALOG_RESOURCE,
        domain: Domain.RASTER,
        uniqueness: { productId: 'p', productType },
        status: ResourceResolutionStatus.UNRESOLVED,
        layer: null,
        capabilities: null,
      },
    });
    const externalLayer = {
      id: 'l2',
      order: 1,
      opacity: 1,
      source: { type: SourceType.EXTERNAL, status: ResourceResolutionStatus.RESOLVED, details: { protocol: 'XYZ', name: 'n', url: 'u' } },
    };

    it('is passed through unchanged (productType is a plain non-nullable string, not a GraphQL enum) while being logged, leaving known values, nulls and external layers untouched', async () => {
      const basemap = {
        id: '1',
        name: 'b',
        layers: [catalogLayer('NotARealProductType'), catalogLayer('Orthophoto'), catalogLayer(null), externalLayer],
      };
      mockedRequestExecutor.mockResolvedValueOnce(axiosRes(basemap));

      const result = await manager.getBasemap('1', CTX);

      expect(result.layers).toEqual(basemap.layers);
      expect(mockLogger.warn).toHaveBeenCalledTimes(1);
    });

    it('is also logged (unchanged) in the list', async () => {
      mockedRequestExecutor.mockResolvedValueOnce(axiosRes([{ id: '1', name: 'b', layers: [catalogLayer('NotARealProductType')] }]));

      const [basemap] = await manager.getBasemaps(CTX);

      expect(basemap.layers).toEqual([catalogLayer('NotARealProductType')]);
    });

    it('is also logged (unchanged) in the import review', async () => {
      mockedRequestExecutor.mockResolvedValueOnce(
        axiosRes({
          id: 'DUMMY',
          name: 'imported',
          isCurrent: false,
          isForPreview: false,
          thumbnail: { url: 'data:image/png;base64,xxx' },
          layers: [catalogLayer('NotARealProductType')],
        })
      );

      const review = await manager.streamBasemapImportValidation(Readable.from([Buffer.from('zip')]), MULTIPART_CONTENT_TYPE, 3, CTX);

      expect(review.layers).toEqual([catalogLayer('NotARealProductType')]);
    });
  });

  describe('getBasemap', () => {
    it('GETs /basemaps/:id with the id encoded', async () => {
      mockedRequestExecutor.mockResolvedValueOnce(axiosRes(SAMPLE_BASEMAP));

      const result = await manager.getBasemap('with space', CTX);

      expect(result).toEqual(SAMPLE_BASEMAP);
      expect(mockedRequestExecutor.mock.calls[0][0].url).toBe('http://basemap-api/basemaps/with%20space');
    });
  });

  describe('createBasemap', () => {
    const input: BasemapInput = {
      name: 'new-basemap',
      isCurrent: false,
      isForPreview: false,
      layers: SAMPLE_LAYERS,
      thumbnail: HOSTED_THUMBNAIL,
    };

    const EXPECTED_ID = getBasemapId([
      { source: { type: 'CATALOG_RESOURCE', uniqueness: { productId: 'prod-1', productType: 'OrthophotoHistory' } } },
      { source: { type: 'EXTERNAL', details: { url: 'http://tiles' } } },
    ]);

    it('POSTs the already-hosted thumbnail reference as-is, with no upload of its own', async () => {
      mockIdIsFree();
      mockedRequestExecutor.mockResolvedValueOnce(axiosRes(SAMPLE_BASEMAP));

      const result = await manager.createBasemap(input, CTX);

      expect(result).toEqual(SAMPLE_BASEMAP);
      expect(mockedRequestExecutor).toHaveBeenCalledTimes(2);

      const [, createCall] = mockedRequestExecutor.mock.calls;
      expect(createCall[0].url).toBe('http://basemap-api/basemaps');
      expect(createCall[1]).toBe('POST');
      const body = createCall[2].data as { thumbnail: unknown; layers: unknown[] };
      expect(body.thumbnail).toEqual(HOSTED_THUMBNAIL);
      expect(body.layers).toEqual([
        {
          id: 'layer-1',
          order: 0,
          opacity: 1,
          shouldBeUsedInModelDraping: undefined,
          source: { type: 'CATALOG_RESOURCE', domain: 'RASTER', uniqueness: { productId: 'prod-1', productType: 'OrthophotoHistory' } },
        },
        {
          id: 'layer-2',
          order: 1,
          opacity: 0.5,
          shouldBeUsedInModelDraping: undefined,
          source: { type: 'EXTERNAL', details: { protocol: 'XYZ', name: 'osm', url: 'http://tiles' } },
        },
      ]);
    });

    it('uploads a thumbnail data URL named after the derived basemap id, then POSTs the resulting hosted reference', async () => {
      mockIdIsFree();
      mockedRequestExecutor.mockResolvedValueOnce(axiosRes('ok')); // upload to data-service
      mockedRequestExecutor.mockResolvedValueOnce(axiosRes(SAMPLE_BASEMAP)); // create
      const dataUrlInput: BasemapInput = { ...input, thumbnail: { url: dataUrl('image/png') } };

      const result = await manager.createBasemap(dataUrlInput, CTX);

      expect(result).toEqual(SAMPLE_BASEMAP);
      expect(mockedRequestExecutor).toHaveBeenCalledTimes(3);
      const [existsCall, uploadCall, createCall] = mockedRequestExecutor.mock.calls;
      expect(existsCall[0].url).toBe(`http://basemap-api/basemaps/${EXPECTED_ID}`);
      expect(existsCall[1]).toBe('GET');
      expect(uploadCall[0].url).toBe('http://data-service/pvc/upload?path=basemaps%2Fthumbnails');
      expect(createCall[0].url).toBe('http://basemap-api/basemaps');
      const body = createCall[2].data as { thumbnail: { url: string } };
      expect(body.thumbnail.url).toBe(hostedThumbnailUrl(`${EXPECTED_ID}.png`));
      expect(body.thumbnail.url).not.toMatch(/^data:/);
    });

    it('names a WebP thumbnail after the derived basemap id too, keeping its format', async () => {
      mockIdIsFree();
      mockedRequestExecutor.mockResolvedValueOnce(axiosRes('ok'));
      mockedRequestExecutor.mockResolvedValueOnce(axiosRes(SAMPLE_BASEMAP));
      const dataUrlInput: BasemapInput = { ...input, thumbnail: { url: dataUrl('image/webp') } };

      await manager.createBasemap(dataUrlInput, CTX);

      const body = mockedRequestExecutor.mock.calls[2][2].data as { thumbnail: { url: string } };
      expect(body.thumbnail.url).toBe(hostedThumbnailUrl(`${EXPECTED_ID}.webp`));
    });

    it('rejects a duplicate create without uploading anything, so the existing thumbnail is untouched', async () => {
      mockedRequestExecutor.mockResolvedValueOnce(axiosRes(SAMPLE_BASEMAP)); // the id is already taken
      const dataUrlInput: BasemapInput = { ...input, thumbnail: { url: dataUrl('image/png') } };

      const failure = manager.createBasemap(dataUrlInput, CTX);

      await expect(failure).rejects.toThrow(
        new Error('basemap "basemap-1" already has the same set of layer sources - update that basemap instead of creating a duplicate')
      );
      await expect(failure).rejects.not.toThrow(EXPECTED_ID);
      expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining(`id: ${EXPECTED_ID}`));
      expect(mockedRequestExecutor).toHaveBeenCalledTimes(1);
      expect(mockedRequestExecutor.mock.calls[0][1]).toBe('GET');
    });

    it.each([
      ['quotes, HTML and Hebrew', `מפה "ראשית" <img src=x onerror="alert(1)"> 'x' &amp;`, (name: string) => `basemap "${name}"`],
      ['no name', undefined, () => 'a basemap'],
      ['a blank name', '  ', () => 'a basemap'],
    ])('names the existing basemap in a duplicate-create error verbatim, or generically (%s)', async (_label, name, expectedSubject) => {
      mockedRequestExecutor.mockResolvedValueOnce(axiosRes({ ...SAMPLE_BASEMAP, name }));

      await expect(manager.createBasemap(input, CTX)).rejects.toThrow(
        new Error(
          `${expectedSubject(name as string)} already has the same set of layer sources - update that basemap instead of creating a duplicate`
        )
      );
    });

    it('propagates a non-404 failure of the id pre-check without uploading anything', async () => {
      mockedRequestExecutor.mockRejectedValueOnce(new Error('basemap-management unreachable'));
      const dataUrlInput: BasemapInput = { ...input, thumbnail: { url: dataUrl('image/png') } };

      await expect(manager.createBasemap(dataUrlInput, CTX)).rejects.toThrow('basemap-management unreachable');
      expect(mockedRequestExecutor).toHaveBeenCalledTimes(1);
    });

    it('rejects an SVG thumbnail data URL without uploading it or creating the basemap', async () => {
      mockIdIsFree();
      const badInput: BasemapInput = { ...input, thumbnail: { url: dataUrl('image/svg+xml') } };

      await expect(manager.createBasemap(badInput, CTX)).rejects.toThrow(/must be an image other than SVG/);
      expect(mockedRequestExecutor).toHaveBeenCalledTimes(1);
      expect(mockedRequestExecutor.mock.calls[0][1]).toBe('GET');
    });

    it.each([
      [
        'provider-specific extras',
        { attribution: '© OpenStreetMap contributors', subdomains: ['a', 'b'] },
        { attribution: '© OpenStreetMap contributors', subdomains: ['a', 'b'] },
      ],
      ['null extras (omitted)', null, undefined],
    ])('forwards an EXTERNAL layer with %s to the basemap API', async (_label, extras, expectedExtras) => {
      mockIdIsFree();
      mockedRequestExecutor.mockResolvedValueOnce(axiosRes(SAMPLE_BASEMAP));
      const details = { protocol: 'XYZ', name: 'osm', url: 'http://tiles', extras };
      const externalInput = {
        ...input,
        layers: [{ id: 'l', order: 0, opacity: 1, source: { type: SourceType.EXTERNAL, details } }],
      } as BasemapInput;

      await manager.createBasemap(externalInput, CTX);

      const sentDetails = (mockedRequestExecutor.mock.calls[1][2].data as { layers: { source: { details: Record<string, unknown> } }[] }).layers[0]
        .source.details;
      expect(sentDetails).toStrictEqual({ protocol: 'XYZ', name: 'osm', url: 'http://tiles', extras: expectedExtras });
    });

    it.each([
      [
        'an unsupported domain',
        { type: SourceType.CATALOG_RESOURCE, domain: Domain.VECTOR, uniqueness: { productId: 'p', productType: 'Orthophoto' } },
        /only RASTER/,
      ],
      ['a missing uniqueness', { type: SourceType.CATALOG_RESOURCE, domain: Domain.RASTER }, /missing uniqueness/],
    ])('rejects a CATALOG_RESOURCE layer with %s before calling the basemap API', async (_label, source, expectedError) => {
      const badInput = { ...input, layers: [{ id: 'l', order: 0, opacity: 1, source }] } as BasemapInput;

      await expect(manager.createBasemap(badInput, CTX)).rejects.toThrow(expectedError);
      expect(mockedRequestExecutor).not.toHaveBeenCalled();
    });

    it('does not duplicate basemap-management validation: shared-schema violations are forwarded and its 400 propagates', async () => {
      const upstreamError = new Error('Request failed with status code 400');
      mockIdIsFree();
      mockedRequestExecutor.mockRejectedValueOnce(upstreamError);
      const badInput = { ...input, name: '   ', layers: [{ ...SAMPLE_LAYERS[0], opacity: 1.5 }] };

      await expect(manager.createBasemap(badInput, CTX)).rejects.toBe(upstreamError);
      expect(mockedRequestExecutor).toHaveBeenCalledTimes(2);
      expect((mockedRequestExecutor.mock.calls[1][2].data as { name: string }).name).toBe('   ');
    });

    it('forwards an incomplete uniqueness as-is - the basemap service stores it and returns the layer as UNRESOLVED', async () => {
      mockIdIsFree();
      mockedRequestExecutor.mockResolvedValueOnce(axiosRes(SAMPLE_BASEMAP));
      const partial: BasemapInput = {
        ...input,
        layers: [
          {
            id: 'l',
            order: 0,
            opacity: 1,
            source: {
              type: SourceType.CATALOG_RESOURCE,
              domain: Domain.RASTER,
              uniqueness: { productId: 'unknown-product', productType: 'Unknown' },
            },
          },
        ],
      };

      await manager.createBasemap(partial, CTX);

      const body = mockedRequestExecutor.mock.calls[1][2].data as { layers: { source: unknown }[] };
      expect(body.layers[0].source).toEqual({
        type: 'CATALOG_RESOURCE',
        domain: 'RASTER',
        uniqueness: { productId: 'unknown-product', productType: 'Unknown' },
      });
    });

    it('propagates basemap persistence failures', async () => {
      mockIdIsFree();
      mockedRequestExecutor.mockRejectedValueOnce(new Error('persist failed'));

      await expect(manager.createBasemap(input, CTX)).rejects.toThrow('persist failed');
      expect(mockedRequestExecutor).toHaveBeenCalledTimes(2);
    });
  });

  describe('updateBasemap', () => {
    const input: BasemapInput = {
      name: 'renamed',
      isCurrent: true,
      isForPreview: false,
      layers: SAMPLE_LAYERS,
      thumbnail: HOSTED_THUMBNAIL,
    };

    it('PUTs an unchanged (already-hosted) thumbnail reference as-is, with no redundant upload', async () => {
      mockCurrentThumbnail();
      mockedRequestExecutor.mockResolvedValueOnce(axiosRes(SAMPLE_BASEMAP));

      const result = await manager.updateBasemap('1', input, CTX);

      expect(result).toEqual(SAMPLE_BASEMAP);
      expect(mockedRequestExecutor).toHaveBeenCalledTimes(2);
      const [, updateCall] = mockedRequestExecutor.mock.calls;
      expect(updateCall[0].url).toBe('http://basemap-api/basemaps/1');
      expect(updateCall[1]).toBe('PUT');
      const body = updateCall[2].data as { thumbnail: unknown };
      expect(body.thumbnail).toEqual(HOSTED_THUMBNAIL);
    });

    it('uploads a new thumbnail data URL via the shared upload path, then PUTs the resulting hosted reference', async () => {
      mockCurrentThumbnail();
      mockIdIsFree();
      mockedRequestExecutor.mockResolvedValueOnce(axiosRes('ok')); // upload to data-service
      mockedRequestExecutor.mockResolvedValueOnce(axiosRes(SAMPLE_BASEMAP)); // update
      mockCleanupDeletes();
      const dataUrlInput: BasemapInput = { ...input, thumbnail: { url: dataUrl('image/webp') } };

      const result = await manager.updateBasemap('1', dataUrlInput, CTX);

      expect(result).toEqual(SAMPLE_BASEMAP);
      expect(mockedRequestExecutor).toHaveBeenCalledTimes(6);
      const [, , uploadCall, updateCall] = mockedRequestExecutor.mock.calls;
      expect(uploadCall[0].url).toBe('http://data-service/pvc/upload?path=basemaps%2Fthumbnails');
      expect(updateCall[0].url).toBe('http://basemap-api/basemaps/1');
      const body = updateCall[2].data as { thumbnail: { url: string } };
      expect(body.thumbnail.url).toBe(hostedThumbnailUrl(`${DERIVED_SAMPLE_ID}.webp`));
    });

    it('names the replacement thumbnail after the id derived from the updated layers, not after the id being updated', async () => {
      mockCurrentThumbnail('http://data-service/pvc/files/basemaps/thumbnails/existing-uuid-id.png');
      mockIdIsFree();
      mockedRequestExecutor.mockResolvedValueOnce(axiosRes('ok'));
      mockedRequestExecutor.mockResolvedValueOnce(axiosRes(SAMPLE_BASEMAP));
      mockCleanupDeletes();
      const dataUrlInput: BasemapInput = { ...input, thumbnail: { url: dataUrl('image/png') } };

      await manager.updateBasemap('existing-uuid-id', dataUrlInput, CTX);

      const body = mockedRequestExecutor.mock.calls[3][2].data as { thumbnail: { url: string } };
      expect(body.thumbnail.url).toBe(hostedThumbnailUrl(`${DERIVED_SAMPLE_ID}.png`));
      expect(body.thumbnail.url).not.toContain('existing-uuid-id');
      expect(mockedRequestExecutor.mock.calls.map((call) => call[1])).toEqual(['GET', 'GET', 'POST', 'PUT', 'GET', 'DELETE']);
      expect(mockedRequestExecutor.mock.calls[3][0].url).toBe('http://basemap-api/basemaps/existing-uuid-id');
    });

    it('keeps naming the replacement after the same id when the layers did not change', async () => {
      mockCurrentThumbnail(`http://data-service/pvc/files/basemaps/thumbnails/${DERIVED_SAMPLE_ID}.png`);
      mockedRequestExecutor.mockResolvedValueOnce(axiosRes('ok'));
      mockedRequestExecutor.mockResolvedValueOnce(axiosRes(SAMPLE_BASEMAP));
      const dataUrlInput: BasemapInput = { ...input, thumbnail: { url: dataUrl('image/png') } };

      await manager.updateBasemap(DERIVED_SAMPLE_ID, dataUrlInput, CTX);

      const body = mockedRequestExecutor.mock.calls[2][2].data as { thumbnail: { url: string } };
      expect(body.thumbnail.url).toBe(hostedThumbnailUrl(`${DERIVED_SAMPLE_ID}.png`));
      expect(mockedRequestExecutor.mock.calls.map((call) => call[1])).toEqual(['GET', 'POST', 'PUT']);
    });

    it('rejects an SVG thumbnail data URL without uploading anything or touching the basemap', async () => {
      const badInput: BasemapInput = { ...input, thumbnail: { url: dataUrl('image/svg+xml') } };

      mockCurrentThumbnail();
      mockIdIsFree();

      await expect(manager.updateBasemap('1', badInput, CTX)).rejects.toThrow(/must be an image other than SVG/);
      expect(mockedRequestExecutor.mock.calls.map((call) => call[1])).toEqual(['GET', 'GET']);
    });

    it('propagates an update failure after the thumbnail was already replaced', async () => {
      mockCurrentThumbnail();
      mockIdIsFree();
      mockedRequestExecutor.mockResolvedValueOnce(axiosRes('ok'));
      mockedRequestExecutor.mockRejectedValueOnce(new Error('update failed'));
      mockCleanupDeletes();
      const dataUrlInput: BasemapInput = { ...input, thumbnail: { url: dataUrl('image/png') } };

      await expect(manager.updateBasemap('1', dataUrlInput, CTX)).rejects.toThrow('update failed');
      expect(mockedRequestExecutor).toHaveBeenCalledTimes(6);
    });

    describe('when the layer composition changes the basemap id', () => {
      const KEPT_BYTES = imageBytes(64);

      it('copies a kept thumbnail that is named after the old id to a file named after the new one, then removes the old file', async () => {
        mockCurrentThumbnail('http://data-service/pvc/files/basemaps/thumbnails/old-id.png');
        mockIdIsFree();
        mockedRequestExecutor.mockResolvedValueOnce(axiosRes(KEPT_BYTES)); // download the kept file
        mockedRequestExecutor.mockResolvedValueOnce(axiosRes('ok')); // upload the copy
        mockedRequestExecutor.mockResolvedValueOnce(axiosRes(SAMPLE_BASEMAP)); // update
        mockCleanupDeletes();
        const keptInput: BasemapInput = { ...input, thumbnail: { url: 'http://data-service/pvc/files/basemaps/thumbnails/old-id.png' } };

        await manager.updateBasemap('old-id', keptInput, CTX);

        const calls = mockedRequestExecutor.mock.calls;
        expect(calls.map((call) => call[1])).toEqual(['GET', 'GET', 'GET', 'POST', 'PUT', 'GET', 'DELETE']);
        expect(calls[2][0].url).toBe('http://data-service/pvc/files/basemaps/thumbnails/old-id.png');
        expect(calls[2][2].responseType).toBe('arraybuffer');
        const body = calls[4][2].data as { thumbnail: { url: string } };
        expect(body.thumbnail.url).toBe(hostedThumbnailUrl(`${DERIVED_SAMPLE_ID}.png`));
        expect(calls[6][0].url).toBe('http://data-service/pvc/files/basemaps/thumbnails/old-id.png');
        expect(calls[6][1]).toBe('DELETE');
      });

      it('leaves a kept thumbnail that is not named after the old id where it is', async () => {
        mockCurrentThumbnail();
        mockedRequestExecutor.mockResolvedValueOnce(axiosRes(SAMPLE_BASEMAP));

        await manager.updateBasemap('old-id', input, CTX);

        expect(mockedRequestExecutor.mock.calls.map((call) => call[1])).toEqual(['GET', 'PUT']);
        const body = mockedRequestExecutor.mock.calls[1][2].data as { thumbnail: unknown };
        expect(body.thumbnail).toEqual(HOSTED_THUMBNAIL);
      });

      it('refuses the update when the derived id already belongs to another basemap, without touching either thumbnail', async () => {
        mockCurrentThumbnail('http://data-service/pvc/files/basemaps/thumbnails/old-id.png');
        mockedRequestExecutor.mockResolvedValueOnce(axiosRes({ ...SAMPLE_BASEMAP, id: DERIVED_SAMPLE_ID })); // the id is taken
        const keptInput: BasemapInput = { ...input, thumbnail: { url: 'http://data-service/pvc/files/basemaps/thumbnails/old-id.png' } };

        const failure = manager.updateBasemap('old-id', keptInput, CTX);

        await expect(failure).rejects.toThrow(
          new Error(
            'basemap "basemap-1" already has the set of layer sources this update would give this basemap - edit or delete that basemap first'
          )
        );
        await expect(failure).rejects.not.toThrow(DERIVED_SAMPLE_ID);
        await expect(failure).rejects.not.toThrow('old-id');
        expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining(`id: old-id, conflicting id: ${DERIVED_SAMPLE_ID}`));
        expect(mockedRequestExecutor.mock.calls.map((call) => call[1])).toEqual(['GET', 'GET']);
      });

      it('propagates a non-404 failure of the id pre-check without uploading anything', async () => {
        mockCurrentThumbnail('http://data-service/pvc/files/basemaps/thumbnails/old-id.png');
        mockedRequestExecutor.mockRejectedValueOnce({ response: { status: 500 } });
        const keptInput: BasemapInput = { ...input, thumbnail: { url: 'http://data-service/pvc/files/basemaps/thumbnails/old-id.png' } };

        await expect(manager.updateBasemap('old-id', keptInput, CTX)).rejects.toMatchObject({ response: { status: 500 } });
        expect(mockedRequestExecutor.mock.calls.map((call) => call[1])).toEqual(['GET', 'GET']);
      });

      it('deletes the copy and keeps the original file when the update fails', async () => {
        mockCurrentThumbnail('http://data-service/pvc/files/basemaps/thumbnails/old-id.png');
        mockIdIsFree();
        mockedRequestExecutor.mockResolvedValueOnce(axiosRes(KEPT_BYTES));
        mockedRequestExecutor.mockResolvedValueOnce(axiosRes('ok'));
        mockedRequestExecutor.mockRejectedValueOnce(new Error('update failed'));
        mockCleanupDeletes();
        const keptInput: BasemapInput = { ...input, thumbnail: { url: 'http://data-service/pvc/files/basemaps/thumbnails/old-id.png' } };

        await expect(manager.updateBasemap('old-id', keptInput, CTX)).rejects.toThrow('update failed');
        const calls = mockedRequestExecutor.mock.calls;
        expect(calls[6][1]).toBe('DELETE');
        expect(calls[6][0].url).toBe(`http://data-service/pvc/files/basemaps/thumbnails/${DERIVED_SAMPLE_ID}.png`);
        expect(calls.some((call) => call[1] === 'DELETE' && call[0].url.includes('old-id'))).toBe(false);
      });
    });
  });

  describe('thumbnail urls', () => {
    const MANAGED = 'http://data-service/pvc/files/basemaps/thumbnails/1.png';
    const otherBytes = imageBytes(64).toString('base64');
    const input: BasemapInput = {
      name: 'thumbnail-url-basemap',
      isCurrent: false,
      isForPreview: false,
      layers: SAMPLE_LAYERS,
      thumbnail: HOSTED_THUMBNAIL,
    };

    function thumbnailOfPut(): string {
      const put = mockedRequestExecutor.mock.calls.find((call) => call[1] === 'PUT');
      return (put?.[2].data as { thumbnail: { url: string } }).thumbnail.url;
    }

    async function updateWith(base64: string, mimeType = 'image/png'): Promise<string> {
      mockedRequestExecutor.mockReset();
      mockCurrentThumbnail();
      mockedRequestExecutor.mockResolvedValueOnce(axiosRes('ok'));
      mockedRequestExecutor.mockResolvedValueOnce(axiosRes(SAMPLE_BASEMAP));
      mockCleanupDeletes();
      await manager.updateBasemap(DERIVED_SAMPLE_ID, { ...input, thumbnail: { url: `data:${mimeType};base64,${base64}` } }, CTX);
      return thumbnailOfPut();
    }

    it('persists the canonical url of an uploaded thumbnail', async () => {
      const url = await updateWith(THUMBNAIL_BASE64);

      expect(url).toBe(`http://data-service/pvc/files/basemaps/thumbnails/${DERIVED_SAMPLE_ID}.png`);
      expect(url).not.toContain('?');
    });

    it('gives the same url when the thumbnail content changes, since the file name is deterministic', async () => {
      const first = await updateWith(THUMBNAIL_BASE64);
      const second = await updateWith(otherBytes);

      expect(second).toBe(first);
    });

    it('persists a hosted url exactly as it arrived, parameters and fragment included', async () => {
      const decorated = { url: `${MANAGED}?token=SECRET#preview` };
      mockCurrentThumbnail(decorated.url);
      mockedRequestExecutor.mockResolvedValueOnce(axiosRes(SAMPLE_BASEMAP));

      await manager.updateBasemap(DERIVED_SAMPLE_ID, { ...input, thumbnail: decorated }, CTX);

      expect(thumbnailOfPut()).toBe(decorated.url);
      expect(mockedRequestExecutor.mock.calls.map((call) => call[1])).toEqual(['GET', 'PUT']);
    });

    it('leaves an externally hosted url exactly as it is, signed parameters and all', async () => {
      const external = { url: 'https://cdn.example.com/thumb.png?Expires=1700000000&X-Amz-Signature=abc' };
      mockCurrentThumbnail(external.url);
      mockedRequestExecutor.mockResolvedValueOnce(axiosRes(SAMPLE_BASEMAP));

      await manager.updateBasemap(DERIVED_SAMPLE_ID, { ...input, thumbnail: external }, CTX);

      expect(thumbnailOfPut()).toBe(external.url);
    });

    it('does not rewrite a stored url when a basemap is retrieved', async () => {
      const stored = { url: `${MANAGED}?token=SECRET` };
      mockedRequestExecutor.mockResolvedValueOnce(axiosRes({ id: '1', name: 'a', thumbnail: stored, layers: [] }));

      const basemap = await manager.getBasemap('1', CTX);

      expect(basemap.thumbnail).toEqual(stored);
    });
  });

  describe('uploadBasemapThumbnail', () => {
    it('still names the file randomly - the standalone mutation has no basemap to name it after', async () => {
      mockedRequestExecutor.mockResolvedValue(axiosRes('ok'));

      const first = await manager.uploadBasemapThumbnail(dataUrl('image/png'), CTX);
      const second = await manager.uploadBasemapThumbnail(dataUrl('image/png'), CTX);

      expect(first.url).not.toBe(second.url);
      expect(first.url).toMatch(/\/basemaps\/thumbnails\/[0-9a-f-]{36}\.png$/);
    });

    it('uploads a PNG thumbnail to data-service and returns its hosted reference', async () => {
      mockedRequestExecutor.mockResolvedValueOnce(axiosRes('ok'));

      const result = await manager.uploadBasemapThumbnail(dataUrl('image/png'), CTX);

      expect(mockedRequestExecutor).toHaveBeenCalledTimes(1);
      const [thumbnailCall] = mockedRequestExecutor.mock.calls;
      expect(thumbnailCall[0].url).toBe('http://data-service/pvc/upload?path=basemaps%2Fthumbnails');
      expect(thumbnailCall[1]).toBe('POST');
      const multipart = (thumbnailCall[2].data as { getBuffer: () => Buffer }).getBuffer().toString('latin1');
      expect(multipart).toMatch(/name="file"; filename="[^"]+\.png"/);
      expect(multipart).toContain('Content-Type: image/png');

      expect(result.url).toMatch(/^http:\/\/data-service\/pvc\/files\/basemaps\/thumbnails\/[^/]+\.png$/);
      expect(Object.keys(result)).toEqual(['url']);
    });

    it.each([
      ['WebP', 'image/webp', 'webp'],
      ['JPEG', 'image/jpeg', 'jpeg'],
      ['GIF', 'image/gif', 'gif'],
      ['AVIF', 'image/avif', 'avif'],
      ['TIFF', 'image/tiff', 'tif'],
      ['an image type mime-db does not list', 'image/x-made-up', 'x-made-up'],
    ])('uploads a %s thumbnail unconverted, naming the file after its declared media type', async (_label, mediaType, extension) => {
      mockedRequestExecutor.mockResolvedValueOnce(axiosRes('ok'));

      const result = await manager.uploadBasemapThumbnail(dataUrl(mediaType), CTX);

      const multipart = (mockedRequestExecutor.mock.calls[0][2].data as { getBuffer: () => Buffer }).getBuffer().toString('latin1');
      expect(multipart).toMatch(new RegExp(`name="file"; filename="[^"]+\\.${extension}"`, 'u'));
      expect(result.url).toMatch(new RegExp(`\\.${extension}$`, 'u'));
      expect(Object.keys(result)).toEqual(['url']);
    });

    it('sends the uploaded bytes to data-service unchanged', async () => {
      mockedRequestExecutor.mockResolvedValueOnce(axiosRes('ok'));
      const bytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x2a, 0x00, 0x13]);

      await manager.uploadBasemapThumbnail(dataUrl('image/jpeg', bytes.toString('base64')), CTX);

      const multipart = (mockedRequestExecutor.mock.calls[0][2].data as { getBuffer: () => Buffer }).getBuffer();
      expect(multipart.toString('latin1')).toContain(bytes.toString('latin1'));
    });

    it.each([
      ['an SVG, whose rendering would run the script it may carry', dataUrl('image/svg+xml'), /must be an image other than SVG/],
      ['declared as HTML', dataUrl('text/html'), /must be an image other than SVG/],
      ['declared as a generic binary', dataUrl('application/octet-stream'), /must be an image other than SVG/],
      ['declared with no media type at all', `data:;base64,${THUMBNAIL_BASE64}`, /must be an image other than SVG/],
      ['a media type smuggling a path separator', dataUrl('image/../../etc/passwd'), /must be an image other than SVG/],
      ['bare base64 rather than a data URL', THUMBNAIL_BASE64, /must be a base64 data URL/],
      ['an empty file', dataUrl('image/png', ''), /the thumbnail is empty/],
    ])('rejects a thumbnail %s, without calling data-service', async (_label, badInput, expectedError) => {
      await expect(manager.uploadBasemapThumbnail(badInput, CTX)).rejects.toThrow(expectedError);
      expect(mockedRequestExecutor).not.toHaveBeenCalled();
    });

    it('rejects a thumbnail exceeding the configured maximum size', async () => {
      const oversized = imageBytes(UPLOAD_MAX_SIZE_BYTES + 1);

      await expect(manager.uploadBasemapThumbnail(dataUrl('image/png', oversized.toString('base64')), CTX)).rejects.toThrow(
        /exceeds the maximum allowed size/
      );
      expect(mockedRequestExecutor).not.toHaveBeenCalled();
    });

    it('accepts a thumbnail exactly at the configured maximum size', async () => {
      const atLimit = imageBytes(UPLOAD_MAX_SIZE_BYTES);

      expect(atLimit).toHaveLength(UPLOAD_MAX_SIZE_BYTES);

      mockedRequestExecutor.mockResolvedValueOnce(axiosRes('ok'));

      await expect(manager.uploadBasemapThumbnail(dataUrl('image/png', atLimit.toString('base64')), CTX)).resolves.toEqual({
        url: expect.stringMatching(/\.png$/) as unknown,
      });
    });

    it('rejects a thumbnail one byte over the configured maximum size', async () => {
      const overLimit = imageBytes(UPLOAD_MAX_SIZE_BYTES + 1);

      await expect(manager.uploadBasemapThumbnail(dataUrl('image/png', overLimit.toString('base64')), CTX)).rejects.toThrow(
        /exceeds the maximum allowed size/
      );
      expect(mockedRequestExecutor).not.toHaveBeenCalled();
    });

    it('propagates data-service upload failures', async () => {
      mockedRequestExecutor.mockRejectedValueOnce(new Error('upload failed'));

      await expect(manager.uploadBasemapThumbnail(dataUrl('image/png'), CTX)).rejects.toThrow('upload failed');
    });
  });

  describe('transaction logs', () => {
    const input: BasemapInput = { name: 'logged', isCurrent: true, isForPreview: false, layers: SAMPLE_LAYERS, thumbnail: HOSTED_THUMBNAIL };

    it('logs the start and the completion of a create with the basemap name and id', async () => {
      mockIdIsFree();
      mockedRequestExecutor.mockResolvedValueOnce(axiosRes(SAMPLE_BASEMAP));

      await manager.createBasemap(input, CTX);

      expect(mockLogger.info).toHaveBeenCalledWith("[BasemapManager][createBasemap] name: 'logged', isCurrent: true, isForPreview: false");
      expect(mockLogger.info).toHaveBeenCalledWith("[BasemapManager][createBasemap] created id: 1, name: 'basemap-1'");
    });

    it('logs the start of an update with the default roles it asks for, so a make-default shows, and its completion', async () => {
      mockCurrentThumbnail();
      mockedRequestExecutor.mockResolvedValueOnce(axiosRes(SAMPLE_BASEMAP));

      await manager.updateBasemap('1', input, CTX);

      expect(mockLogger.info).toHaveBeenCalledWith("[BasemapManager][updateBasemap] id: 1, name: 'logged', isCurrent: true, isForPreview: false");
      expect(mockLogger.info).toHaveBeenCalledWith("[BasemapManager][updateBasemap] updated id: 1, newId: '1', name: 'basemap-1'");
    });

    it('logs the completion of a delete with the name read for the thumbnail cleanup, with no extra request', async () => {
      mockCurrentThumbnail();
      mockedRequestExecutor.mockResolvedValueOnce(axiosRes(undefined));
      mockCleanupDeletes();

      await manager.deleteBasemap('1', CTX);

      expect(mockLogger.info).toHaveBeenCalledWith("[BasemapManager][deleteBasemap] deleted id: 1, name: 'basemap-1'");
    });

    it('logs the completion of an import validation with the package name, never its bytes', async () => {
      mockedRequestExecutor.mockResolvedValueOnce(
        axiosRes({ ...SAMPLE_BASEMAP, id: 'DUMMY', name: 'imported', thumbnail: { url: dataUrl('image/png') } })
      );

      await manager.streamBasemapImportValidation(Readable.from([Buffer.from('zip')]), MULTIPART_CONTENT_TYPE, 3, CTX);

      expect(mockLogger.info).toHaveBeenCalledWith("[BasemapManager][streamBasemapImportValidation] validated name: 'imported', layers: 0");
      expect(mockLogger.info).not.toHaveBeenCalledWith(expect.stringContaining('base64'));
    });
  });

  describe('deleteBasemap', () => {
    it('DELETEs /basemaps/:id and returns "ok"', async () => {
      mockCurrentThumbnail();
      mockedRequestExecutor.mockResolvedValueOnce(axiosRes(undefined));
      mockCleanupDeletes();

      const result = await manager.deleteBasemap('1', CTX);

      expect(result).toBe('ok');
      expect(mockedRequestExecutor).toHaveBeenCalledWith({ url: 'http://basemap-api/basemaps/1', exposureType: 'SERVICE' }, 'DELETE', {}, CTX);
    });
  });

  describe('thumbnail file cleanup', () => {
    const MANAGED = 'http://data-service/pvc/files/basemaps/thumbnails/1.png';
    const input: BasemapInput = {
      name: 'cleanup-basemap',
      isCurrent: false,
      isForPreview: false,
      layers: SAMPLE_LAYERS,
      thumbnail: HOSTED_THUMBNAIL,
    };
    const pngDataUrl = { url: dataUrl('image/png') };
    const webpDataUrl = { url: dataUrl('image/webp') };

    function deleteCalls(): { url: string; method: string }[] {
      return mockedRequestExecutor.mock.calls.filter((call) => call[1] === 'DELETE').map((call) => ({ url: call[0].url, method: call[1] }));
    }

    describe('after a basemap is deleted', () => {
      it('deletes the thumbnail file it was using', async () => {
        mockCurrentThumbnail(`${MANAGED}?token=SECRET`);
        mockedRequestExecutor.mockResolvedValueOnce(axiosRes(undefined));
        mockCleanupDeletes();

        await manager.deleteBasemap('1', CTX);

        expect(deleteCalls()).toEqual([
          { url: 'http://basemap-api/basemaps/1', method: 'DELETE' },
          { url: 'http://data-service/pvc/files/basemaps/thumbnails/1.png', method: 'DELETE' },
        ]);
      });

      it('reads the thumbnail url before deleting the basemap, not after', async () => {
        mockCurrentThumbnail(MANAGED);
        mockedRequestExecutor.mockResolvedValueOnce(axiosRes(undefined));
        mockCleanupDeletes();

        await manager.deleteBasemap('1', CTX);

        expect(mockedRequestExecutor.mock.calls.map((call) => call[1])).toEqual(['GET', 'DELETE', 'GET', 'DELETE']);
      });

      it('keeps a file another basemap still references', async () => {
        mockCurrentThumbnail(MANAGED);
        mockedRequestExecutor.mockResolvedValueOnce(axiosRes(undefined));
        mockedRequestExecutor.mockResolvedValueOnce(axiosRes([{ id: 'other', thumbnail: { url: `${MANAGED}?token=OTHER#preview` } }]));

        await manager.deleteBasemap('1', CTX);

        expect(deleteCalls()).toEqual([{ url: 'http://basemap-api/basemaps/1', method: 'DELETE' }]);
      });

      it('never deletes an external thumbnail url', async () => {
        mockCurrentThumbnail('https://cdn.example.com/someone-elses.png');
        mockedRequestExecutor.mockResolvedValueOnce(axiosRes(undefined));

        await manager.deleteBasemap('1', CTX);

        expect(deleteCalls()).toEqual([{ url: 'http://basemap-api/basemaps/1', method: 'DELETE' }]);
      });

      it('still deletes the basemap when the thumbnail cannot be removed, and does not mask anything', async () => {
        mockCurrentThumbnail(MANAGED);
        mockedRequestExecutor.mockResolvedValueOnce(axiosRes(undefined));
        mockedRequestExecutor.mockResolvedValueOnce(axiosRes([]));
        mockedRequestExecutor.mockRejectedValueOnce(new Error('pvc unavailable'));

        await expect(manager.deleteBasemap('1', CTX)).resolves.toBe('ok');
        expect(mockLogger.error).toHaveBeenCalledWith(expect.stringContaining('pvc unavailable'));
      });

      it('does not attempt cleanup or an existence re-check when BMM DELETE fails', async () => {
        mockCurrentThumbnail(MANAGED);
        mockedRequestExecutor.mockRejectedValueOnce(new Error('timeout'));

        await expect(manager.deleteBasemap('1', CTX)).rejects.toThrow('timeout');
        expect(deleteCalls()).toEqual([{ url: 'http://basemap-api/basemaps/1', method: 'DELETE' }]);
        expect(mockedRequestExecutor).toHaveBeenCalledTimes(2);
      });

      it.each([404, 409, 502])('preserves the BMM %s failure without touching the thumbnail', async (status) => {
        mockCurrentThumbnail(MANAGED);
        const error = { response: { status } };
        mockedRequestExecutor.mockRejectedValueOnce(error);

        await expect(manager.deleteBasemap('1', CTX)).rejects.toBe(error);
        expect(deleteCalls()).toEqual([{ url: 'http://basemap-api/basemaps/1', method: 'DELETE' }]);
        expect(mockedRequestExecutor).toHaveBeenCalledTimes(2);
      });

      it('keeps the file and reports success when the post-delete reference check fails', async () => {
        mockCurrentThumbnail(MANAGED);
        mockedRequestExecutor.mockResolvedValueOnce(axiosRes(undefined));
        mockedRequestExecutor.mockRejectedValueOnce(new Error('listing unavailable'));

        await expect(manager.deleteBasemap('1', CTX)).resolves.toBe('ok');
        expect(deleteCalls()).toEqual([{ url: 'http://basemap-api/basemaps/1', method: 'DELETE' }]);
        expect(mockLogger.error).toHaveBeenCalledWith(expect.stringContaining('listing unavailable'));
      });

      it('still deletes through BMM when the initial thumbnail lookup fails', async () => {
        mockedRequestExecutor.mockRejectedValueOnce(new Error('lookup unavailable'));
        mockedRequestExecutor.mockResolvedValueOnce(axiosRes(undefined));

        await expect(manager.deleteBasemap('a/b', CTX)).resolves.toBe('ok');
        expect(deleteCalls()).toEqual([{ url: 'http://basemap-api/basemaps/a%2Fb', method: 'DELETE' }]);
        expect(mockedRequestExecutor).toHaveBeenCalledTimes(2);
      });
    });

    describe('after a create fails', () => {
      it('deletes the thumbnail it just uploaded', async () => {
        mockIdIsFree();
        mockedRequestExecutor.mockResolvedValueOnce(axiosRes('ok')); // upload
        mockedRequestExecutor.mockRejectedValueOnce(new Error('create failed'));
        mockCleanupDeletes();

        await expect(manager.createBasemap({ ...input, thumbnail: pngDataUrl }, CTX)).rejects.toThrow('create failed');
        expect(deleteCalls()).toHaveLength(1);
        expect(deleteCalls()[0].url).toContain('/pvc/files/basemaps/thumbnails/');
      });

      it('keeps the file when a basemap now references it - a lost race must not strip its thumbnail', async () => {
        mockIdIsFree();
        mockedRequestExecutor.mockResolvedValueOnce(axiosRes('ok')); // upload
        mockedRequestExecutor.mockRejectedValueOnce(new Error('conflict'));
        const derivedId = getBasemapId([
          { source: { type: 'CATALOG_RESOURCE', uniqueness: { productId: 'prod-1', productType: 'OrthophotoHistory' } } },
          { source: { type: 'EXTERNAL', details: { url: 'http://tiles' } } },
        ]);
        mockedRequestExecutor.mockResolvedValueOnce(
          axiosRes([{ id: derivedId, thumbnail: { url: `http://data-service/pvc/files/basemaps/thumbnails/${derivedId}.png` } }])
        );

        await expect(manager.createBasemap({ ...input, thumbnail: pngDataUrl }, CTX)).rejects.toThrow('conflict');
        expect(deleteCalls()).toEqual([]);
      });

      it('deletes nothing when no thumbnail was uploaded', async () => {
        mockIdIsFree();
        mockedRequestExecutor.mockRejectedValueOnce(new Error('create failed'));

        await expect(manager.createBasemap(input, CTX)).rejects.toThrow('create failed');
        expect(deleteCalls()).toEqual([]);
      });

      it('surfaces the original error even when the cleanup itself fails', async () => {
        mockIdIsFree();
        mockedRequestExecutor.mockResolvedValueOnce(axiosRes('ok'));
        mockedRequestExecutor.mockRejectedValueOnce(new Error('create failed'));
        mockedRequestExecutor.mockRejectedValueOnce(new Error('listing unavailable'));

        await expect(manager.createBasemap({ ...input, thumbnail: pngDataUrl }, CTX)).rejects.toThrow('create failed');
        expect(mockLogger.error).toHaveBeenCalledWith(expect.stringContaining('listing unavailable'));
      });
    });

    describe('after an update', () => {
      // addressed by the id its layers derive to: the update replaces the thumbnail, not the identity
      const UPDATED_ID = DERIVED_SAMPLE_ID;
      const MANAGED = `http://data-service/pvc/files/basemaps/thumbnails/${UPDATED_ID}.png`;

      it('deletes the previous file when the format changed', async () => {
        mockCurrentThumbnail(MANAGED);
        mockedRequestExecutor.mockResolvedValueOnce(axiosRes('ok')); // upload webp
        mockedRequestExecutor.mockResolvedValueOnce(axiosRes(SAMPLE_BASEMAP)); // update
        mockCleanupDeletes();

        await manager.updateBasemap(UPDATED_ID, { ...input, thumbnail: webpDataUrl }, CTX);

        expect(deleteCalls()).toEqual([{ url: `http://data-service/pvc/files/basemaps/thumbnails/${UPDATED_ID}.png`, method: 'DELETE' }]);
      });

      it('deletes nothing when the replacement reuses the same file name', async () => {
        mockCurrentThumbnail(MANAGED);
        mockedRequestExecutor.mockResolvedValueOnce(axiosRes('ok')); // upload png over png
        mockedRequestExecutor.mockResolvedValueOnce(axiosRes(SAMPLE_BASEMAP));

        await manager.updateBasemap(UPDATED_ID, { ...input, thumbnail: pngDataUrl }, CTX);

        expect(deleteCalls()).toEqual([]);
      });

      it('deletes the new file and preserves the previous one when the update fails', async () => {
        mockCurrentThumbnail(MANAGED);
        mockedRequestExecutor.mockResolvedValueOnce(axiosRes('ok')); // upload webp
        mockedRequestExecutor.mockRejectedValueOnce(new Error('update failed'));
        mockCleanupDeletes();

        await expect(manager.updateBasemap(UPDATED_ID, { ...input, thumbnail: webpDataUrl }, CTX)).rejects.toThrow('update failed');
        expect(deleteCalls()).toEqual([{ url: `http://data-service/pvc/files/basemaps/thumbnails/${UPDATED_ID}.webp`, method: 'DELETE' }]);
      });

      it('deletes nothing on failure when the upload overwrote the file in place', async () => {
        mockCurrentThumbnail(MANAGED);
        mockedRequestExecutor.mockResolvedValueOnce(axiosRes('ok')); // upload png over png
        mockedRequestExecutor.mockRejectedValueOnce(new Error('update failed'));

        await expect(manager.updateBasemap(UPDATED_ID, { ...input, thumbnail: pngDataUrl }, CTX)).rejects.toThrow('update failed');
        expect(deleteCalls()).toEqual([]);
      });

      it('keeps the new file when the update actually went through behind an error', async () => {
        mockCurrentThumbnail(MANAGED);
        mockedRequestExecutor.mockResolvedValueOnce(axiosRes('ok')); // upload webp
        mockedRequestExecutor.mockRejectedValueOnce(new Error('timeout'));
        mockedRequestExecutor.mockResolvedValueOnce(
          axiosRes([{ id: UPDATED_ID, thumbnail: { url: `http://data-service/pvc/files/basemaps/thumbnails/${UPDATED_ID}.webp` } }])
        );

        await expect(manager.updateBasemap(UPDATED_ID, { ...input, thumbnail: webpDataUrl }, CTX)).rejects.toThrow('timeout');
        expect(deleteCalls()).toEqual([]);
      });

      it('does not delete a hosted url the caller supplied when the update fails', async () => {
        mockCurrentThumbnail(MANAGED);
        mockedRequestExecutor.mockRejectedValueOnce(new Error('update failed'));

        const supplied = { url: 'http://data-service/pvc/files/basemaps/thumbnails/someone-else.png' };
        await expect(manager.updateBasemap(UPDATED_ID, { ...input, thumbnail: supplied }, CTX)).rejects.toThrow('update failed');
        expect(deleteCalls()).toEqual([]);
      });
    });

    describe('file path extraction', () => {
      it.each([
        ['a plain url', MANAGED, 'http://data-service/pvc/files/basemaps/thumbnails/1.png'],
        ['a url with a query', `${MANAGED}?token=SECRET`, 'http://data-service/pvc/files/basemaps/thumbnails/1.png'],
        ['a url with several parameters', `${MANAGED}?expires=1&token=SECRET`, 'http://data-service/pvc/files/basemaps/thumbnails/1.png'],
        ['a fragment', `${MANAGED}#frag`, 'http://data-service/pvc/files/basemaps/thumbnails/1.png'],
        ['a query and a fragment', `${MANAGED}?token=SECRET#frag`, 'http://data-service/pvc/files/basemaps/thumbnails/1.png'],
        ['a fragment carrying a question mark', `${MANAGED}#frag?token=SECRET`, 'http://data-service/pvc/files/basemaps/thumbnails/1.png'],
        [
          'a name needing escaping',
          'http://data-service/pvc/files/basemaps/thumbnails/a%20b.png',
          'http://data-service/pvc/files/basemaps/thumbnails/a%20b.png',
        ],
      ])('derives the delete path from %s', async (_label, stored, expected) => {
        mockCurrentThumbnail(stored);
        mockedRequestExecutor.mockResolvedValueOnce(axiosRes(undefined));
        mockCleanupDeletes();

        await manager.deleteBasemap('1', CTX);

        expect(deleteCalls()[1]?.url).toBe(expected);
      });

      it.each([
        ['another data-service folder', 'http://data-service/pvc/files/other/1.png'],
        ['a nested path', 'http://data-service/pvc/files/basemaps/thumbnails/nested/1.png'],
        ['a nested path that resolves back into the folder', 'http://data-service/pvc/files/basemaps/thumbnails/nested/../1.png'],
        ['a traversal out of the folder', 'http://data-service/pvc/files/basemaps/thumbnails/../../etc/passwd'],
        ['a traversal attempt', 'http://data-service/pvc/files/basemaps/thumbnails/..'],
        ['a single dot', 'http://data-service/pvc/files/basemaps/thumbnails/.'],
        ['encoded traversal', 'http://data-service/pvc/files/basemaps/thumbnails/%2e%2e'],
        ['an encoded slash', 'http://data-service/pvc/files/basemaps/thumbnails/..%2fother.png'],
        ['an encoded backslash', 'http://data-service/pvc/files/basemaps/thumbnails/..%5cother.png'],
        ['double encoding', 'http://data-service/pvc/files/basemaps/thumbnails/%252e%252e%252fother.png'],
        ['a null byte', 'http://data-service/pvc/files/basemaps/thumbnails/a%00.png'],
        ['malformed encoding', 'http://data-service/pvc/files/basemaps/thumbnails/bad%name.png'],
        ['a trailing percent', 'http://data-service/pvc/files/basemaps/thumbnails/trailing%'],
        ['a different host', 'http://evil.example.com/pvc/files/basemaps/thumbnails/1.png'],
        ['a port-normalised host', 'http://data-service:80/pvc/files/basemaps/thumbnails/1.png'],
        ['an empty file name', 'http://data-service/pvc/files/basemaps/thumbnails/'],
        ['an empty file name behind a query', 'http://data-service/pvc/files/basemaps/thumbnails/?token=SECRET'],
        ['a data url', 'data:image/png;base64,iVBORw0KGgo='],
      ])('refuses to delete %s', async (_label, stored) => {
        mockCurrentThumbnail(stored);
        mockedRequestExecutor.mockResolvedValueOnce(axiosRes(undefined));

        await manager.deleteBasemap('1', CTX);

        expect(deleteCalls()).toEqual([{ url: 'http://basemap-api/basemaps/1', method: 'DELETE' }]);
      });
    });
  });

  describe('streamBasemapExport', () => {
    it('asks basemap-management for the export as a stream, so the ZIP is never buffered or re-encoded here', async () => {
      const upstream = Readable.from([Buffer.from('zip-bytes')]);
      mockedRequestExecutor.mockResolvedValueOnce(
        axiosRes(upstream, { 'content-type': 'application/zip', 'content-disposition': 'attachment; filename="my-export.zip"' })
      );

      const result = await manager.streamBasemapExport('1', CTX);

      expect(result.data).toBe(upstream);
      expect(result.headers).toEqual({ 'content-type': 'application/zip', 'content-disposition': 'attachment; filename="my-export.zip"' });
      expect(mockedRequestExecutor.mock.calls[0][0]).toEqual({ url: 'http://basemap-api/basemaps/1/export', exposureType: SERVICE.exposureType });
      expect(mockedRequestExecutor.mock.calls[0][1]).toBe('GET');
      expect(mockedRequestExecutor.mock.calls[0][2]).toEqual({ responseType: 'stream', headers: { 'x-client-response-type': 'stream' } });
    });

    it('forwards the request context, so authentication is preserved on the way to basemap-management', async () => {
      const ctx: IContext = { requestHeaders: { origin: 'https://catalog.example.com' } };
      mockedRequestExecutor.mockResolvedValueOnce(axiosRes(Readable.from([])));

      await manager.streamBasemapExport('1', ctx);

      expect(mockedRequestExecutor.mock.calls[0][3]).toBe(ctx);
    });

    it('encodes the basemap id into the upstream path', async () => {
      mockedRequestExecutor.mockResolvedValueOnce(axiosRes(Readable.from([])));

      await manager.streamBasemapExport('a/b c', CTX);

      expect(mockedRequestExecutor.mock.calls[0][0].url).toBe('http://basemap-api/basemaps/a%2Fb%20c/export');
    });

    it('propagates upstream errors', async () => {
      mockedRequestExecutor.mockRejectedValueOnce(new Error('upstream export failed'));

      await expect(manager.streamBasemapExport('1', CTX)).rejects.toThrow('upstream export failed');
    });
  });

  describe('streamBasemapImportValidation', () => {
    it("forwards the multipart stream as-is, under the caller's content-type, and passes the reviewed Basemap through", async () => {
      const previewThumbnail = { url: dataUrl('image/png') };
      mockedRequestExecutor.mockResolvedValueOnce(
        axiosRes({ id: 'DUMMY', name: 'imported', isCurrent: false, isForPreview: false, thumbnail: previewThumbnail, layers: [] })
      );

      const packageStream = Readable.from([Buffer.from('zip-bytes')]);
      const result = await manager.streamBasemapImportValidation(packageStream, MULTIPART_CONTENT_TYPE, 9, CTX);

      expect(result).toEqual({ id: 'DUMMY', name: 'imported', isCurrent: false, isForPreview: false, thumbnail: previewThumbnail, layers: [] });
      expect(mockedRequestExecutor).toHaveBeenCalledTimes(1);
      const call = mockedRequestExecutor.mock.calls[0];
      expect(call[0].url).toBe('http://basemap-api/basemaps/import/validate');
      expect(call[1]).toBe('POST');
      expect(call[2].data).toBe(packageStream);
      expect(call[2].headers).toEqual({ 'content-type': MULTIPART_CONTENT_TYPE, 'content-length': '9' });
    });

    it('omits content-length when the caller could not declare one, leaving the body chunked', async () => {
      mockedRequestExecutor.mockResolvedValueOnce(axiosRes({ id: 'DUMMY', name: 'imported', layers: [] }));

      await manager.streamBasemapImportValidation(Readable.from([Buffer.from('zip')]), MULTIPART_CONTENT_TYPE, undefined, CTX);

      expect(mockedRequestExecutor.mock.calls[0][2].headers).toEqual({ 'content-type': MULTIPART_CONTENT_TYPE });
    });

    it('passes the preview thumbnail through as-is (data URL), without uploading or hosting anything', async () => {
      const previewThumbnail = { url: dataUrl('image/png') };
      mockedRequestExecutor.mockResolvedValueOnce(
        axiosRes({ id: 'DUMMY', name: 'imported', isCurrent: false, isForPreview: false, thumbnail: previewThumbnail, layers: [] })
      );

      const result = await manager.streamBasemapImportValidation(Readable.from([Buffer.from('zip')]), MULTIPART_CONTENT_TYPE, 3, CTX);

      expect(mockedRequestExecutor).toHaveBeenCalledTimes(1);
      expect(mockedRequestExecutor.mock.calls[0][0].url).toBe('http://basemap-api/basemaps/import/validate');
      expect(result.thumbnail).toEqual(previewThumbnail);
    });

    it('propagates upstream validation errors', async () => {
      mockedRequestExecutor.mockRejectedValueOnce(new Error('invalid package'));

      await expect(manager.streamBasemapImportValidation(Readable.from([Buffer.from('zip')]), MULTIPART_CONTENT_TYPE, 3, CTX)).rejects.toThrow(
        'invalid package'
      );
    });
  });
});
