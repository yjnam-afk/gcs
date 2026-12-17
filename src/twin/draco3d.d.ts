/** draco3d 에는 형식 선언이 없다. 쓰는 것만 적는다 */
declare module 'draco3d' {
  interface Floats { GetValue(i: number): number }
  interface Mesh { num_points(): number; num_faces(): number }
  interface Decoder {
    DecodeBufferToMesh(buffer: unknown, mesh: Mesh): { ok(): boolean };
    GetAttributeByUniqueId(mesh: Mesh, id: number): unknown;
    GetAttributeFloatForAllPoints(mesh: Mesh, attribute: unknown, out: Floats): boolean;
    GetFaceFromMesh(mesh: Mesh, face: number, out: Floats): boolean;
  }
  interface Draco {
    Decoder: new () => Decoder;
    DecoderBuffer: new () => { Init(data: Int8Array, length: number): void };
    Mesh: new () => Mesh;
    DracoFloat32Array: new () => Floats;
    DracoInt32Array: new () => Floats;
    destroy(o: unknown): void;
  }
  const draco3d: { createDecoderModule(options: object): Promise<Draco> };
  export default draco3d;
}
