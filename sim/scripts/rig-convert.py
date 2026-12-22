# EXPERIMENT (#36): convert a rigged FBX/GLB to a web GLB (textures scaled, WebP) for ?skier=.
# blender -b --python convert.py -- in.fbx out.glb [maxTex] [dropNormal]
import bpy, sys
argv = sys.argv[sys.argv.index('--')+1:]
src, out = argv[0], argv[1]
maxtex = int(argv[2]) if len(argv) > 2 else 1024
drop_normal = len(argv) > 3 and argv[3] == '1'
bpy.ops.wm.read_factory_settings(use_empty=True)
if src.endswith('.fbx'): bpy.ops.import_scene.fbx(filepath=src)
else: bpy.ops.import_scene.gltf(filepath=src)
for m in bpy.data.materials:
    if not m.node_tree: continue
    nt = m.node_tree
    for n in list(nt.nodes):
        if n.type == 'TEX_IMAGE' and n.image:
            name = n.image.name.lower()
            if 'specular' in name or (drop_normal and 'normal' in name):
                nt.nodes.remove(n); continue
            w, h = n.image.size
            if max(w, h) > maxtex:
                f = maxtex / max(w, h)
                n.image.scale(int(w*f), int(h*f))
for o in bpy.data.objects:
    if o.type == 'EMPTY' and not o.children: bpy.data.objects.remove(o)
bpy.ops.export_scene.gltf(filepath=out, export_format='GLB', export_image_format='WEBP',
    export_image_quality=82, export_animations=False, export_morph=False, export_yup=True,
    export_skins=True, export_def_bones=False)
print('DONE', out)
