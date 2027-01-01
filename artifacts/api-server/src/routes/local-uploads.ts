import { Router, type IRouter, type Request } from "express";
import { getAuth } from "@clerk/express";
import path from "node:path";
import {
  canReadPrivateStorageTarget,
  localUploadTarget,
  verifyChatMediaGrant,
  type ChatMediaGrant,
} from "../lib/private-storage-access";

interface LocalUploadsRouterDependencies {
  uploadsDir: string;
  getUserId(req: Request): string | null;
  authorizeRead(input: {
    target: ReturnType<typeof localUploadTarget>;
    userId: string | null;
    chatGrant: ChatMediaGrant | null;
  }): Promise<boolean>;
}

const defaultDependencies: LocalUploadsRouterDependencies = {
  uploadsDir: path.join(process.cwd(), "uploads"),
  getUserId: (req) => getAuth(req).userId ?? null,
  authorizeRead: canReadPrivateStorageTarget,
};

export function createLocalUploadsRouter(
  dependencies: LocalUploadsRouterDependencies = defaultDependencies,
): IRouter {
const router: IRouter = Router();
router.get("/:filename", async (req: Request, res): Promise<void> => {
  const filename = Array.isArray(req.params.filename)
    ? req.params.filename[0]
    : req.params.filename;
  const target = localUploadTarget(filename ?? "");
  if (!target) {
    res.status(404).json({ error: "File not found" });
    return;
  }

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

  try {
    const authorized = await dependencies.authorizeRead({
      target,
      userId,
      chatGrant: validChatGrant ? chatGrant : null,
    });
    if (!authorized) {
      res.status(404).json({ error: "File not found" });
      return;
    }
    res.setHeader("Cache-Control", "private, no-store, max-age=0");
    res.setHeader("Vary", "Cookie");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.sendFile(filename!, { root: dependencies.uploadsDir, dotfiles: "deny" }, (error) => {
      if (error && !res.headersSent) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          res.status(404).json({ error: "File not found" });
          return;
        }
        req.log.error({ err: error }, "Error serving private upload");
        res.status(500).json({ error: "Failed to serve file" });
      }
    });
  } catch (error) {
    req.log.error({ err: error }, "Error authorizing private upload");
    res.status(500).json({ error: "Failed to serve file" });
  }
});
return router;
}

export default createLocalUploadsRouter();
