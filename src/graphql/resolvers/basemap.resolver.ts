import { container } from 'tsyringe';
import { Resolver, Query, Mutation, Arg, Ctx } from 'type-graphql';
import { Logger } from '@map-colonies/js-logger';
import { BasemapManager } from '../../common/basemap-manager/basemap-manager';
import { Services } from '../../common/constants';
import { IContext } from '../../common/interfaces';
import { extractErrorMessage, stringifyObject } from '../../utils';
import { Basemap, BasemapInput, BasemapThumbnail } from '../basemap';

@Resolver()
export class BasemapResolver {
  private readonly logger: Logger;
  private readonly basemapManager: BasemapManager;

  public constructor() {
    this.logger = container.resolve(Services.LOGGER);
    this.basemapManager = container.resolve(BasemapManager);
  }

  @Query(() => [Basemap])
  public async basemaps(@Ctx() ctx: IContext): Promise<Basemap[]> {
    try {
      return await this.basemapManager.getBasemaps(ctx);
    } catch (err) {
      this.logger.error(`[BasemapManager][basemaps][ERROR] ${extractErrorMessage(err)}`);
      throw err;
    }
  }

  @Query(() => Basemap, { nullable: true })
  public async basemap(@Arg('id') id: string, @Ctx() ctx: IContext): Promise<Basemap> {
    try {
      return await this.basemapManager.getBasemap(id, ctx);
    } catch (err) {
      this.logger.error(`[BasemapManager][basemap][ERROR] id: ${id} ${extractErrorMessage(err)}`);
      throw err;
    }
  }

  @Mutation(() => Basemap)
  public async createBasemap(@Arg('data') data: BasemapInput, @Ctx() ctx: IContext): Promise<Basemap> {
    try {
      return await this.basemapManager.createBasemap(data, ctx);
    } catch (err) {
      this.logger.error(`[BasemapManager][createBasemap][ERROR] ${stringifyObject({ name: data.name })} ${extractErrorMessage(err)}`);
      throw err;
    }
  }

  @Mutation(() => Basemap)
  public async updateBasemap(@Arg('id') id: string, @Arg('data') data: BasemapInput, @Ctx() ctx: IContext): Promise<Basemap> {
    try {
      return await this.basemapManager.updateBasemap(id, data, ctx);
    } catch (err) {
      this.logger.error(`[BasemapManager][updateBasemap][ERROR] id: ${id}, ${stringifyObject({ name: data.name })} ${extractErrorMessage(err)}`);
      throw err;
    }
  }

  @Mutation(() => BasemapThumbnail)
  public async uploadBasemapThumbnail(@Arg('dataUrl') dataUrl: string, @Ctx() ctx: IContext): Promise<BasemapThumbnail> {
    try {
      return await this.basemapManager.uploadBasemapThumbnail(dataUrl, ctx);
    } catch (err) {
      this.logger.error(`[BasemapManager][uploadBasemapThumbnail][ERROR] ${extractErrorMessage(err)}`);
      throw err;
    }
  }

  @Mutation(() => String)
  public async deleteBasemap(@Arg('id') id: string, @Ctx() ctx: IContext): Promise<string> {
    try {
      return await this.basemapManager.deleteBasemap(id, ctx);
    } catch (err) {
      this.logger.error(`[BasemapManager][deleteBasemap][ERROR] id: ${id} ${extractErrorMessage(err)}`);
      throw err;
    }
  }
}
