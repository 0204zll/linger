export const BUNDLED_LOCALMODELS_KIT_FILENAME: "bundled-localmodels-kit.tgz";
export const BUNDLED_LOCALMODELS_RUNTIME_FILENAME: "bundled-localmodels-runtime.tgz";

export interface BundledLocalmodelsKitDistribution {
  platform: string;
  arch: string;
  localmodelsTool: {
    sha256: string;
    bytes: number;
    pythonRuntime?: {
      sha256: string;
      bytes: number;
    };
  };
}

export interface StagedBundledArchive {
  source: string;
  destination: string;
  target: string;
  bytes: number;
  sha256: string;
}

export interface StagedBundledLocalmodelsKit extends StagedBundledArchive {
  pythonRuntime?: StagedBundledArchive;
}

export function stageBundledLocalmodelsKit(options: {
  kitDir: string | undefined;
  distribution: BundledLocalmodelsKitDistribution | undefined;
  installerDir: string;
}): Promise<StagedBundledLocalmodelsKit | null>;
