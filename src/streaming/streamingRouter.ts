import { Router } from 'express';
import { StatusCodes } from 'http-status-codes';
import { StreamingController } from './streamingController';

export const streamingRouter = (): Router => {
  const router = Router();
  const controller = new StreamingController();

  router.get('/file', (req, res) => {
    controller.getStreamFile(req, res).catch((err) => {
      res.status(StatusCodes.INTERNAL_SERVER_ERROR).send(err);
    });
  });
  router.get('/zipshape', (req, res) => {
    controller.getZipShapefile(req, res).catch((error) => {
      res.send(error);
    });
  });
  router.post('/basemaps/import/validate', (req, res) => {
    controller.postBasemapImportValidation(req, res).catch((err) => {
      res.status(StatusCodes.INTERNAL_SERVER_ERROR).send(err);
    });
  });
  router.get('/basemaps/:basemapId/export', (req, res) => {
    controller.getBasemapExport(req, res).catch((err) => {
      res.status(StatusCodes.INTERNAL_SERVER_ERROR).send(err);
    });
  });
  // router.post('/file', (req, res) => {
  //   controller.writeStreamFile(req, res).catch((err) => {
  //     res.status(StatusCodes.INTERNAL_SERVER_ERROR).send(err);
  //   });
  // });

  return router;
};
