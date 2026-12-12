import { verifyArchiveSeal } from "@/cli/archive-verification.mjs";
import { instanceIssuer, loadInstanceVerifiers } from "./instanceKey";
import { instancePqConfigured, loadInstancePqKeys } from "./instanceKeysPq";
import type { InstanceArtifactTrust } from "./registry/instance-artifacts";

export async function loadInstanceArtifactTrust(): Promise<InstanceArtifactTrust> {
  const legacy = loadInstanceVerifiers();
  const seal = process.env.INSTANCE_ARCHIVE_SEAL;
  if (!instancePqConfigured() && seal === undefined) return { legacy };
  const issuer = instanceIssuer();
  const rootThumbprint = process.env.INSTANCE_ROOT_THUMBPRINT;
  if (!issuer || !rootThumbprint) return { legacy, pqUnavailable: true, archiveUnavailable: seal !== undefined };
  const { root, certified } = await loadInstancePqKeys();
  const archive = seal !== undefined && root ? verifyArchiveSeal(seal, { issuer, rootKey: root, rootThumbprint }) : null;
  return {
    legacy,
    ...(root && certified?.some(key => key.pc_use === undefined)
      ? { pq: { issuer, rootKey: root, rootThumbprint, keys: certified } } : { pqUnavailable: true }),
    ...(archive ? { archive } : seal !== undefined ? { archiveUnavailable: true } : {}),
  };
}
