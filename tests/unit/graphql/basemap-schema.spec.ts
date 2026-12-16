/* eslint-disable @typescript-eslint/naming-convention -- __typename is dictated by GraphQL */
import 'reflect-metadata';
import { AxiosRequestConfig, AxiosResponse } from 'axios';
import { graphql, GraphQLNamedType, GraphQLSchema, printType } from 'graphql';
import { buildSchemaSync } from 'type-graphql';
import { container } from 'tsyringe';
import { BasemapManager } from '../../../src/common/basemap-manager/basemap-manager';
import { Services } from '../../../src/common/constants';
import { IConfig, IContext, IService } from '../../../src/common/interfaces';
import { BasemapResolver } from '../../../src/graphql/resolvers/basemap.resolver';
import { requestExecutor } from '../../../src/utils';

jest.mock('../../../src/utils', () => ({
  ...jest.requireActual('../../../src/utils'),
  requestExecutor: jest.fn(),
}));

const mockedRequestExecutor = requestExecutor as unknown as jest.Mock<Promise<AxiosResponse>, [IService, string, AxiosRequestConfig, IContext]>;

const REST_BASEMAP = {
  id: 'b1',
  name: 'basemap',
  thumbnail: { url: 'http://blob/thumb.png' },
  isCurrent: true,
  isForPreview: false,
  layers: [
    {
      id: 'resolved',
      order: 0,
      opacity: 1,
      source: {
        type: 'CATALOG_RESOURCE',
        domain: 'RASTER',
        uniqueness: { productId: 'prod-1', productType: 'Orthophoto' },
        status: 'RESOLVED',
        layer: { id: 'record-1', productId: 'prod-1', productType: 'Orthophoto', productName: 'France' },
        capabilities: {
          id: 'prod-1-Orthophoto',
          style: [{ value: 'default', isDefault: 'true' }],
          format: ['image/jpeg'],
          tileMatrixSet: [],
          url: [],
        },
      },
    },
    {
      id: 'unresolved',
      order: 1,
      opacity: 1,
      source: {
        type: 'CATALOG_RESOURCE',
        domain: 'RASTER',
        uniqueness: { productId: 'gone', productType: 'OrthophotoBest' },
        status: 'UNRESOLVED',
        layer: null,
        capabilities: null,
      },
    },
    {
      id: 'external',
      order: 2,
      opacity: 0.5,
      source: { type: 'EXTERNAL', status: 'RESOLVED', details: { protocol: 'XYZ', name: 'osm', url: 'http://tiles/{z}/{x}/{y}' } },
    },
  ],
};

const QUERY = `{
  basemaps {
    id
    layers {
      id
      source {
        __typename
        ... on CatalogResourceSource { type domain status uniqueness { productId productType } layer { id productType } capabilities { id format } }
        ... on ExternalLayerSource { type status details { protocol name url } }
      }
    }
  }
}`;

describe('Basemap GraphQL schema', () => {
  let schema: GraphQLSchema;

  const createBasemap = jest.fn().mockResolvedValue(REST_BASEMAP);
  const getBasemaps = jest.fn().mockResolvedValue([REST_BASEMAP]);

  beforeAll(() => {
    container.register(Services.LOGGER, { useValue: { info: jest.fn(), error: jest.fn(), debug: jest.fn(), warn: jest.fn() } });
    container.register(BasemapManager, { useValue: { getBasemaps, createBasemap } as unknown as BasemapManager });
    schema = buildSchemaSync({ resolvers: [BasemapResolver] });
  });

  it('resolves every output source variant by its type, passing productType through as a plain string', async () => {
    const result = await graphql({ schema, source: QUERY, contextValue: { requestHeaders: {} } });

    expect(result.errors).toBeUndefined();
    expect(result.data).toEqual({
      basemaps: [
        {
          id: 'b1',
          layers: [
            {
              id: 'resolved',
              source: {
                __typename: 'CatalogResourceSource',
                type: 'CATALOG_RESOURCE',
                domain: 'RASTER',
                status: 'RESOLVED',
                uniqueness: { productId: 'prod-1', productType: 'Orthophoto' },
                layer: { id: 'record-1', productType: 'ORTHOPHOTO' },
                capabilities: { id: 'prod-1-Orthophoto', format: ['image/jpeg'] },
              },
            },
            {
              id: 'unresolved',
              source: {
                __typename: 'CatalogResourceSource',
                type: 'CATALOG_RESOURCE',
                domain: 'RASTER',
                status: 'UNRESOLVED',
                uniqueness: { productId: 'gone', productType: 'OrthophotoBest' },
                layer: null,
                capabilities: null,
              },
            },
            {
              id: 'external',
              source: {
                __typename: 'ExternalLayerSource',
                type: 'EXTERNAL',
                status: 'RESOLVED',
                details: { protocol: 'XYZ', name: 'osm', url: 'http://tiles/{z}/{x}/{y}' },
              },
            },
          ],
        },
      ],
    });
  });

  describe('createBasemap input', () => {
    const MUTATION = `mutation create($data: BasemapInput!) { createBasemap(data: $data) { id } }`;
    const layer = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
      id: 'l1',
      order: 0,
      opacity: 1,
      source: { type: 'CATALOG_RESOURCE', domain: 'RASTER', uniqueness: { productId: 'prod-1', productType: 'Orthophoto' } },
      ...overrides,
    });
    const data = (layers: Record<string, unknown>[]): Record<string, unknown> => ({
      name: 'b',
      isCurrent: false,
      isForPreview: false,
      layers,
      thumbnail: { url: 'http://blob/thumb.png' },
    });

    beforeEach(() => createBasemap.mockClear());

    it('forwards productType through as a plain string', async () => {
      const result = await graphql({ schema, source: MUTATION, variableValues: { data: data([layer()]) }, contextValue: { requestHeaders: {} } });

      expect(result.errors).toBeUndefined();
      expect(createBasemap.mock.calls).toMatchObject([
        // second argument is the GraphQL context
        [{ layers: [{ source: { uniqueness: { productId: 'prod-1', productType: 'Orthophoto' } } }] }, {}],
      ]);
    });

    it.each([['a non-integer order', layer({ order: 1.5 })]])('rejects %s before reaching the manager', async (_label, invalidLayer) => {
      const result = await graphql({
        schema,
        source: MUTATION,
        variableValues: { data: data([invalidLayer]) },
        contextValue: { requestHeaders: {} },
      });

      expect(result.errors).toBeDefined();
      expect(createBasemap).not.toHaveBeenCalled();
    });
  });

  it('keeps the public basemap type contract (Int fields, plain string productType, single generated write shape)', () => {
    const print = (name: string): string => printType(schema.getType(name) as GraphQLNamedType);

    expect(print('RasterUniqueness')).toContain('productType: String!');
    expect(print('RasterUniquenessInput')).toContain('productType: String!');
    expect(print('BasemapLayer')).toContain('order: Int!');
    expect(print('BasemapLayerInput')).toContain('order: Int!');
    expect(print('BasemapThumbnail')).toContain('url: String!');
    expect(print('BasemapThumbnailInput')).toContain('url: String!');
    expect(print('ResourceResolutionStatus')).toMatch(/RESOLVED\s+UNRESOLVED/);
    expect(print('BasemapInput')).toContain('thumbnail: BasemapThumbnailInput!');
    expect(schema.getType('CreateBasemapInput')).toBeUndefined();
    expect(schema.getType('UpdateBasemapInput')).toBeUndefined();
    expect(schema.getType('ImportReviewRoleConflict')).toBeUndefined();
    expect(schema.getType('ImportReviewThumbnail')).toBeUndefined();
    expect(schema.getType('ImportReviewLayer')).toBeUndefined();
    expect(schema.getType('ImportReview')).toBeUndefined();
    expect(print('Basemap')).toContain('thumbnail: BasemapThumbnail!');
    expect(print('Basemap')).toContain('layers: [BasemapLayer!]!');
  });

  const fieldLines = (typeName: string): string[] =>
    printType(schema.getType(typeName) as GraphQLNamedType)
      .split('\n')
      .slice(1, -1)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);

  it.each(['RasterUniqueness', 'RasterUniquenessInput'])('makes both halves of %s mandatory and non-nullable', (typeName) => {
    expect(fieldLines(typeName)).toEqual(['productId: String!', 'productType: String!']);
  });

  it.each(['BasemapThumbnail', 'BasemapThumbnailInput'])('gives %s url as its only field', (typeName) => {
    expect(fieldLines(typeName)).toEqual(['url: String!']);
  });

  it('exposes a dedicated thumbnail-upload mutation returning the hosted reference', () => {
    const mutationType = schema.getMutationType();
    const uploadField = mutationType?.getFields().uploadBasemapThumbnail;

    expect(uploadField?.type.toString()).toBe('BasemapThumbnail!');
    expect(uploadField?.args.map((arg) => arg.name)).toEqual(['base64']);
  });

  it('exposes no import-validation mutation: the package travels over the REST multipart route instead', () => {
    const mutationType = schema.getMutationType();

    expect(mutationType?.getFields().validateBasemapImport).toBeUndefined();
    expect(Object.keys(mutationType?.getFields() ?? {})).toEqual(
      expect.arrayContaining(['createBasemap', 'updateBasemap', 'deleteBasemap', 'uploadBasemapThumbnail'])
    );
  });

  describe('deleteBasemap through the existing mutation and a real BasemapManager', () => {
    const source = 'mutation { deleteBasemap(id: "b1") }';
    const contextValue = { requestHeaders: { authorization: 'test-auth' } };
    let deleteSchema: GraphQLSchema;

    beforeEach(() => {
      mockedRequestExecutor.mockReset();
      const config = {
        get: (key: string) => ({ url: key === 'dataService' ? 'http://data-service' : 'http://basemap-api', exposureType: 'SERVICE' }),
      } as unknown as IConfig;
      const logger = { info: jest.fn(), error: jest.fn(), debug: jest.fn(), warn: jest.fn() };
      container.register(Services.LOGGER, { useValue: logger });
      container.register(BasemapManager, { useValue: new BasemapManager(config, logger as never) });
      deleteSchema = buildSchemaSync({ resolvers: [BasemapResolver] });
    });

    it.each([false, true])('returns ok after BMM succeeds, even if thumbnail cleanup fails: %s', async (cleanupFails) => {
      mockedRequestExecutor.mockResolvedValueOnce({
        data: { thumbnail: { url: 'http://data-service/pvc/files/basemaps/thumbnails/b1.png' } },
      } as AxiosResponse);
      mockedRequestExecutor.mockResolvedValueOnce({ data: undefined } as AxiosResponse);
      mockedRequestExecutor.mockResolvedValueOnce({ data: [] } as AxiosResponse);
      if (cleanupFails) {
        mockedRequestExecutor.mockRejectedValueOnce(new Error('pvc unavailable'));
      } else {
        mockedRequestExecutor.mockResolvedValueOnce({ data: undefined } as AxiosResponse);
      }

      const result = await graphql({ schema: deleteSchema, source, contextValue });

      expect(result.errors).toBeUndefined();
      expect(result.data).toEqual({ deleteBasemap: 'ok' });
      expect(mockedRequestExecutor.mock.calls.map(([service, method]) => [service.url, method])).toEqual([
        ['http://basemap-api/basemaps/b1', 'GET'],
        ['http://basemap-api/basemaps/b1', 'DELETE'],
        ['http://basemap-api/basemaps', 'GET'],
        ['http://data-service/pvc/files/basemaps/thumbnails/b1.png', 'DELETE'],
      ]);
      expect(mockedRequestExecutor.mock.calls.map((call) => call[3])).toEqual([contextValue, contextValue, contextValue, contextValue]);
    });

    it('returns a GraphQL error and never calls thumbnail DELETE when BMM rejects deletion', async () => {
      mockedRequestExecutor.mockResolvedValueOnce({ data: REST_BASEMAP } as AxiosResponse);
      const error = new Error('BMM persistence failed');
      mockedRequestExecutor.mockRejectedValueOnce(error);

      const result = await graphql({ schema: deleteSchema, source, contextValue });

      expect(result.errors?.[0].originalError).toBe(error);
      expect(result.data).toBeNull();
      expect(mockedRequestExecutor).toHaveBeenCalledTimes(2);
    });
  });

  describe('unrecognized productType through a real BasemapManager and a real graphql() execution', () => {
    const mockConfig = { get: () => ({ url: 'http://basemap-api', exposureType: 'SERVICE' }) } as unknown as IConfig;

    afterAll(() => {
      container.register(BasemapManager, {
        useValue: { getBasemaps, createBasemap } as unknown as BasemapManager,
      });
    });

    it('is forwarded as-is, with no GraphQL errors, alongside a warning log', async () => {
      const warn = jest.fn();
      const mockLogger = { info: jest.fn(), error: jest.fn(), debug: jest.fn(), warn };
      container.register(Services.LOGGER, { useValue: mockLogger });
      container.register(BasemapManager, { useValue: new BasemapManager(mockConfig, mockLogger as never) });
      const realManagerSchema = buildSchemaSync({ resolvers: [BasemapResolver] });
      const unrecognizedLayerSource = {
        type: 'CATALOG_RESOURCE',
        domain: 'RASTER',
        status: 'UNRESOLVED',
        uniqueness: { productId: 'p', productType: 'NotARealProductType' },
        layer: null,
        capabilities: null,
      };
      mockedRequestExecutor.mockResolvedValueOnce({
        data: [{ id: 'b1', name: 'b', layers: [{ id: 'l1', order: 0, opacity: 1, source: unrecognizedLayerSource }] }],
      } as AxiosResponse);

      const result = await graphql({
        schema: realManagerSchema,
        source: '{ basemaps { id layers { source { ... on CatalogResourceSource { uniqueness { productType } } } } } }',
        contextValue: { requestHeaders: {} },
      });

      expect(result.errors).toBeUndefined();
      expect(result.data).toEqual({ basemaps: [{ id: 'b1', layers: [{ source: { uniqueness: { productType: 'NotARealProductType' } } }] }] });
      expect(warn).toHaveBeenCalledTimes(1);
    });
  });
});
