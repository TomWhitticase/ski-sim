// Test only: the skier GLBs from disk, without their textures (Node has no image decoder).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';

import { assetFrom, type HumanAsset, type HumanKind, setHumanLoader } from './human-body';

function withoutTextures(glb: Buffer): ArrayBuffer {
  const jsonLength = glb.readUInt32LE(12);
  const json = JSON.parse(glb.subarray(20, 20 + jsonLength).toString('utf8')) as Record<
    string,
    unknown
  >;
  delete json.textures;
  delete json.images;
  delete json.samplers;
  for (const m of (json.materials ?? []) as Record<string, Record<string, unknown>>[]) {
    delete m.normalTexture;
    if (m.pbrMetallicRoughness) delete m.pbrMetallicRoughness.baseColorTexture;
  }
  json.extensionsUsed = (json.extensionsUsed as string[]).filter((e) => e !== 'EXT_texture_webp');
  json.extensionsRequired = (json.extensionsRequired as string[]).filter(
    (e) => e !== 'EXT_texture_webp',
  );
  let text = JSON.stringify(json);
  while (text.length % 4) text += ' ';
  const head = Buffer.alloc(20);
  const rest = glb.subarray(20 + jsonLength);
  head.writeUInt32LE(0x46546c67, 0);
  head.writeUInt32LE(2, 4);
  head.writeUInt32LE(20 + text.length + rest.length, 8);
  head.writeUInt32LE(text.length, 12);
  head.writeUInt32LE(0x4e4f534a, 16);
  const out = Buffer.concat([head, Buffer.from(text), rest]);
  return out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength);
}

export async function loadFromDisk(kind: HumanKind): Promise<HumanAsset> {
  const file = fileURLToPath(new URL(`../assets/skiers/${kind}.glb`, import.meta.url));
  const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
  const gltf = await loader.parseAsync(withoutTextures(readFileSync(file)), '');
  return assetFrom(gltf.scene, gltf.scenes[0]!.userData);
}

export function useDiskSkiers(): void {
  setHumanLoader(loadFromDisk);
}
