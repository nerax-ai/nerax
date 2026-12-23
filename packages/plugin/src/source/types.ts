export type PluginSourceType = 'npm' | 'file' | 'github';

export interface PluginSourceDescriptor {
  type: PluginSourceType;
  ref: string;
  installArg: string;
  version?: string;
  branch?: string;
  subdir?: string;
  registry?: string;
}

export interface GithubPluginSource {
  owner: string;
  repo: string;
}
