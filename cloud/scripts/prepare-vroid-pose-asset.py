"""Copy the authored, bound skin primitives from a CC0 VRoid 0.x base GLB.

The output retains the original vertex, joint, and weight bytes. The existing
eye surfaces close the eye sockets. The model is rendered in one matte color.
"""

import json
import struct
import sys
from pathlib import Path


def prepare(source: Path, target: Path) -> None:
    data = source.read_bytes()
    magic, version, total, size, chunk = struct.unpack_from("<4sIII4s", data)
    if (magic, version, total, chunk) != (b"glTF", 2, len(data), b"JSON"):
        raise ValueError("Expected a VRM 0.x binary glTF model")
    original = json.loads(data[20:20 + size])
    blob_size, blob_type = struct.unpack_from("<I4s", data, 20 + size)
    blob = data[28 + size:]
    if blob_type != b"BIN\0" or blob_size != len(blob) or original.get("extensionsRequired"):
        raise ValueError("Expected one uncompressed source buffer")
    meta = original["extensions"]["VRM"]["meta"]
    if meta["licenseName"] != "CC0":
        raise ValueError("This asset requires a separate license review")

    document = {key: original[key] for key in ("scene", "scenes", "nodes", "skins")}
    document["asset"] = {"version": "2.0", "copyright": "pixiv VRoid Studio base assets, CC0 1.0"}
    document["accessors"] = []
    document["bufferViews"] = []
    buffer = bytearray()
    accessors = {}
    views = {}

    def add_view(index):
        if index not in views:
            value = dict(original["bufferViews"][index])
            start = value.get("byteOffset", 0)
            if value["buffer"] != 0 or value.get("extensions"):
                raise ValueError("Unexpected source buffer view")
            views[index] = len(document["bufferViews"])
            value["byteOffset"] = len(buffer)
            buffer.extend(blob[start:start + value["byteLength"]])
            buffer.extend(b"\0" * (-len(buffer) % 4))
            document["bufferViews"].append(value)
        return views[index]

    def add_accessor(index):
        if index not in accessors:
            value = dict(original["accessors"][index])
            if "sparse" in value:
                raise ValueError("Unexpected sparse skin accessor")
            value["bufferView"] = add_view(value["bufferView"])
            accessors[index] = len(document["accessors"])
            document["accessors"].append(value)
        return accessors[index]

    for skin in document["skins"]:
        skin["inverseBindMatrices"] = add_accessor(skin["inverseBindMatrices"])

    document["meshes"] = []
    for mesh in original["meshes"]:
        if any(mesh.get("weights", [])):
            raise ValueError("The source must use its authored neutral shape")
        parts = []
        for primitive in mesh["primitives"]:
            material = original["materials"][primitive["material"]]["name"]
            if not (material.endswith("_SKIN") or "_EyeWhite_" in material):
                continue
            parts.append({
                "attributes": {
                    key: add_accessor(index)
                    for key, index in primitive["attributes"].items()
                    if key in {"POSITION", "NORMAL", "JOINTS_0", "WEIGHTS_0"}
                },
                "indices": add_accessor(primitive["indices"]),
                "mode": primitive.get("mode", 4),
            })
        if not parts:
            raise ValueError("No authored skin primitive in " + mesh["name"])
        document["meshes"].append({"name": mesh["name"], "primitives": parts})
    document["buffers"] = [{"byteLength": len(buffer)}]
    encoded = json.dumps(document, separators=(",", ":")).encode("utf-8")
    encoded += b" " * (-len(encoded) % 4)
    target.write_bytes(
        struct.pack("<4sIII4s", b"glTF", 2, 28 + len(encoded) + len(buffer), len(encoded), b"JSON")
        + encoded + struct.pack("<I4s", len(buffer), b"BIN\0") + buffer
    )


if __name__ == "__main__":
    prepare(Path(sys.argv[1]), Path(sys.argv[2]))
