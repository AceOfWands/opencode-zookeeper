export class IdentityNotFoundError extends Error {
  readonly code = "IDENTITY_NOT_FOUND";

  constructor(id: string) {
    super(`Identity '${id}' not found`);
    this.name = "IdentityNotFoundError";
  }
}

export class IdentityAlreadyExistsError extends Error {
  readonly code = "IDENTITY_ALREADY_EXISTS";

  constructor(id: string) {
    super(`Identity '${id}' already exists`);
    this.name = "IdentityAlreadyExistsError";
  }
}

export class IdentityConflictError extends Error {
  readonly code = "IDENTITY_CONFLICT";

  constructor() {
    super("Identity was modified by another operation. Reload it before saving.");
    this.name = "IdentityConflictError";
  }
}
