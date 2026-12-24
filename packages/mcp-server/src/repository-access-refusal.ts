import { LaunchError } from "@armada/core";

/** The fixed public remedies of a repository access refusal; nothing else may be republished as one. */
export const repositoryAccessMessage = (message: string | null | undefined): message is string =>
  typeof message === "string" &&
  (/^Repository [A-Za-z0-9][A-Za-z0-9_.-]{0,80} needs a GitHub connection with read access\. Run armada account login github, grant your account and the Armada GitHub App access, then launch again\.$/.test(
    message,
  ) ||
    /^Repository [A-Za-z0-9][A-Za-z0-9_.-]{0,80} could not be verified as public before launch\. Run armada account login github or retry when GitHub is available\.$/.test(
      message,
    ));

export function storedRepositoryAccessMessage(reason: string | null) {
  const message = reason?.replace("Run armada github connect", "Run armada account login github");
  return repositoryAccessMessage(message) ? message : undefined;
}

/** A proven GitHub refusal (401, 403 or 404) classified by the shared snapshot refresh or the preflight. */
export function isRepositoryAccessRefusal(error: unknown): error is LaunchError {
  return error instanceof LaunchError && error.code === "no_credentials" && repositoryAccessMessage(error.message);
}
