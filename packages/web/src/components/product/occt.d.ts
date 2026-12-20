declare module 'occt-import-js' {
  type Attribute = { array: number[] };
  type Read = (data: Uint8Array, options: null) => {
    success: boolean;
    meshes: { attributes: { position: Attribute; normal?: Attribute }; index: Attribute; color?: number[] }[];
  };
  export default function init(options?: { locateFile: (name: string) => string }): Promise<{
    ReadStepFile: Read; ReadIgesFile: Read; ReadBrepFile: Read;
  }>;
}
