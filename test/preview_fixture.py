import json
from xml.etree import ElementTree
import zipfile


def write_vsix(path, manifest, lock, identities):
    document = ElementTree.Element("PackageManifest", xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011")
    metadata = ElementTree.SubElement(document, "Metadata")
    for attributes in identities:
        ElementTree.SubElement(metadata, "Identity", attributes)
    with zipfile.ZipFile(path, "w") as archive:
        archive.writestr("extension/package.json", json.dumps(manifest))
        archive.writestr("extension/runtime-lock.json", json.dumps(lock))
        archive.writestr("extension.vsixmanifest", ElementTree.tostring(document))
