import { Router, type IRouter } from "express";
import healthRouter from "./health";
import proxyRouter from "./proxy";
import ogRouter from "./og";
import adminRouter from "./admin";

const router: IRouter = Router();
const publicRootRouter: IRouter = Router();

router.use(healthRouter);
router.use(ogRouter);
router.use(adminRouter);
router.use(proxyRouter);

publicRootRouter.use(healthRouter);
publicRootRouter.use(ogRouter);
publicRootRouter.use(proxyRouter);

export { publicRootRouter };
export default router;
