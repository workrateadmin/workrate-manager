import { Router, type IRouter, type Request, type Response } from "express";
import {
  findCompanyLogoAssetByPublicId,
  rasterizeCompanyLogo,
  verifyCompanyLogoAssetStorage,
} from "../lib/company-logo-assets";

const router: IRouter = Router();
const PUBLIC_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Company logos are intentionally public brand assets. This route serves only
 * registered company-logo objects; it never accepts an object path or URL.
 */
router.get(
  "/company-logos/:publicId",
  async (req: Request, res: Response): Promise<void> => {
    const publicId = req.params.publicId;
    if (typeof publicId !== "string" || !PUBLIC_ID.test(publicId)) {
      res.status(404).end();
      return;
    }

    try {
      const asset = await findCompanyLogoAssetByPublicId(publicId);
      if (!asset) {
        res.status(404).end();
        return;
      }
      const source = await verifyCompanyLogoAssetStorage(asset);
      const png = await rasterizeCompanyLogo(source, asset.contentType);
      if (!png) {
        res.status(404).end();
        return;
      }
      res.setHeader("Content-Type", "image/png");
      res.setHeader("Content-Disposition", "inline");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
      res.setHeader("Cache-Control", "public, max-age=3600, immutable");
      res.status(200).end(png);
    } catch {
      req.log?.warn(
        { event: "company_logo_serve_failed" },
        "Registered company logo could not be served",
      );
      res.status(404).end();
    }
  },
);

export default router;
