// The web bundle only needs GraphQLError because CopilotKit subclasses it for
// client-side error reporting. Server GraphQL tooling keeps the real package.
export class GraphQLError extends Error {
  readonly extensions: Record<string, unknown>;
  readonly locations: unknown;
  readonly path: unknown;
  readonly nodes: unknown;
  readonly source: unknown;
  readonly positions: unknown;
  readonly originalError: unknown;

  constructor(
    message = "Unknown error occurred",
    options: {
      extensions?: Record<string, unknown>;
      locations?: unknown;
      path?: unknown;
      nodes?: unknown;
      source?: unknown;
      positions?: unknown;
      originalError?: unknown;
    } = {},
  ) {
    super(message);
    this.name = "GraphQLError";
    this.extensions = options.extensions ?? {};
    this.locations = options.locations;
    this.path = options.path;
    this.nodes = options.nodes;
    this.source = options.source;
    this.positions = options.positions;
    this.originalError = options.originalError ?? options.extensions?.originalError;
  }

  toJSON() {
    return {
      message: this.message,
      locations: this.locations,
      path: this.path,
      extensions: this.extensions,
    };
  }

  toString() {
    return this.message;
  }
}

export function formatError(error: GraphQLError) {
  return error.toJSON();
}
