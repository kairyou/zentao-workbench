export interface CommitApiKeys {
  readonly persistent: boolean;
  read(baseUrl: string): Promise<string | undefined>;
  write(baseUrl: string, key: string | undefined): Promise<void>;
}

export function sessionCommitApiKeys(): CommitApiKeys {
  const keys = new Map<string, string>();
  return {
    persistent: false,
    read: async (baseUrl) => keys.get(baseUrl),
    async write(baseUrl, key) {
      if (key) keys.set(baseUrl, key);
      else keys.delete(baseUrl);
    },
  };
}
