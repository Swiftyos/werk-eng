export interface NativeDocument {
  version: string;
  units: string;
  features: Array<{
    id: string;
    name: string;
    type: string;
    suppressed: boolean;
    canSuppress: boolean;
    bodyIds: string[];
    parameters: Array<{key: string; value: string | number | boolean; unit?: string; editable: boolean}>;
  }>;
  bodies: Array<{id: string; name: string; finish?: string}>;
  warnings: string[];
}
