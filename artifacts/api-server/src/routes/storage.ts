import { Readable } from "stream";
import { Router, type IRouter, type Request, type Response } from "express";
import { getAuth } from "@clerk/express";

import {
  ObjectNotFoundError,
  ObjectStorageService,
} from "../lib/objectStorage";
import { getWorkRateEnvironment } from "../lib/runtime-environment";
import {
  canReadPrivateStorageTarget,
  objectStorageTarget,
  verifyChatMediaGrant,
  type ChatMediaGrant,
  type PrivateStorageTarget,
} from "../lib/private-storage-access";

interface StorageRouterDependencies {
  getUserId(req: Request): string | null;
  authorizePrivateRead(input: {
    target: PrivateStorageTarget | null;
    userId: string | null;
    chatGrant: ChatMediaGrant | null;
  }): Promise<boolean>;
  objectStorageService: Pick<ObjectStorageService, "searchPublicObject" | "downloadObject" | "getObjectEntityFile">;
}

const defaultDependencies: StorageRouterDependencies = {
  getUserId: (req) => getAuth(req).userId ?? null,
  authorizePrivateRead: canReadPrivateStorageTarget,
  objectStorageService: new ObjectStorageService(),
};

export function createStorageRouter(
  dependencies: StorageRouterDependencies = defaultDependencies,
): IRouter {
  const router: IRouter = Router();

  /**
   * GET /storage/public-objects/*
   * Serve assets explicitly configured as public.
   */
  router.get(
    "/storage/public-objects/*filePath",
    async (req: Request, res: Response) => {
      try {
        const raw = req.params.filePath;
        const filePath = Array.isArray(raw) ? raw.join("/") : raw;
        const file = await dependencies.objectStorageService.searchPublicObject(filePath);
        if (!file) {
          res.status(404).json({ error: "File not found" });
          return;
        }

        const response = await dependencies.objectStorageService.downloadObject(file);
        res.status(response.status);
        response.headers.forEach((value, key) => res.setHeader(key, value));

        if (response.body) {
          Readable.fromWeb(response.body as ReadableStream<Uint8Array>).pipe(res);
        } else {
          res.end();
        }
      } catch (error) {
        req.log.error({ err: error }, "Error serving public object");
        res.status(500).json({ error: "Failed to serve public object" });
      }
    },
  );

  /**
   * GET /storage/objects/*
   * Private media requires either an authenticated tenant-owned reference or
   * a short-lived signed grant for an attachment on that enquiry.
   */
  router.get("/storage/objects/*path", async (req: Request, res: Response) => {
    try {
      const raw = req.params.path;
      const wildcardPath = Array.isArray(raw) ? raw.join("/") : raw;
      const parts = wildcardPath.split("/");
      const namespace = parts[0] === getWorkRateEnvironment() ? parts[1] : parts[0];
      if (namespace === "finance") {
        res.status(404).json({ error: "Object not found" });
        return;
      }

      const objectPath = `/objects/${wildcardPath}`;
      const target = objectStorageTarget(objectPath);
      const rawEnquiryId = req.query.mediaEnquiryId;
      const rawExpiresAt = req.query.mediaExpiresAt;
      const rawSignature = req.query.mediaSignature;
      const chatGrant = typeof rawEnquiryId === "string"
        && typeof rawExpiresAt === "string"
        && typeof rawSignature === "string"
        ? {
            enquiryId: Number(rawEnquiryId),
            expiresAt: Number(rawExpiresAt),
            signature: rawSignature,
          }
        : null;
      const userId = dependencies.getUserId(req);
      const validChatGrant = verifyChatMediaGrant(target, chatGrant);
      if (!userId && !validChatGrant) {
        res.status(401).json({ error: "Sign in or use the matching customer chat link." });
        return;
      }

      const authorized = await dependencies.authorizePrivateRead({
        target,
        userId,
        chatGrant: validChatGrant ? chatGrant : null,
      });
      if (!authorized) {
        // Do not disclose whether an unauthorized object exists.
        res.status(404).json({ error: "Object not found" });
        return;
      }

      const objectFile = await dependencies.objectStorageService.getObjectEntityFile(objectPath);
      const response = await dependencies.objectStorageService.downloadObject(objectFile);

      res.status(response.status);
      response.headers.forEach((value, key) => res.setHeader(key, value));
      res.setHeader("Cache-Control", "private, no-store, max-age=0");
      res.setHeader("Vary", "Cookie");
      res.setHeader("Referrer-Policy", "no-referrer");
      res.setHeader("X-Content-Type-Options", "nosniff");

      if (response.body) {
        Readable.fromWeb(response.body as ReadableStream<Uint8Array>).pipe(res);
      } else {
        res.end();
      }
    } catch (error) {
      if (error instanceof ObjectNotFoundError) {
        req.log.warn({ err: error }, "Object not found");
        res.status(404).json({ error: "Object not found" });
        return;
      }
      req.log.error({ err: error }, "Error serving object");
      res.status(500).json({ error: "Failed to serve object" });
    }
  });

  return router;
}

export default createStorageRouter();
