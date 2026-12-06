"""Pin an anonymously available, tested multi-platform core image by digest."""
import argparse
import hashlib
import json
import re
from pathlib import Path
from urllib.request import Request, urlopen

PACKAGE = "by-eureka/eureka-vscode-runtime"
REGISTRY = f"https://ghcr.io/v2/{PACKAGE}"
ACCEPT = ", ".join(["application/vnd.oci.image.index.v1+json", "application/vnd.oci.image.manifest.v1+json",
                    "application/vnd.docker.distribution.manifest.list.v2+json", "application/vnd.docker.distribution.manifest.v2+json"])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("revision", help="Full source commit used in the successful runtime images workflow")
    args = parser.parse_args()
    if not re.fullmatch(r"[a-f0-9]{40}", args.revision):
        parser.error("expected a full Git commit")
    url = f"https://ghcr.io/token?service=ghcr.io&scope=repository:{PACKAGE}:pull"
    with urlopen(url, timeout=30) as response:
        token = json.load(response)["token"]

    def manifest(ref):
        request = Request(f"{REGISTRY}/manifests/{ref}", headers={"Authorization": f"Bearer {token}", "Accept": ACCEPT})
        with urlopen(request, timeout=30) as response:
            raw = response.read()
            digest = "sha256:" + hashlib.sha256(raw).hexdigest()
            if response.headers["Docker-Content-Digest"] != digest or (ref.startswith("sha256:") and ref != digest):
                raise ValueError("Registry manifest digest mismatch")
            return digest, json.loads(raw)

    digest, index = manifest(args.revision + "-core")
    platforms = {}
    for descriptor in index["manifests"]:
        platform = descriptor["platform"]
        if platform["os"] != "linux":
            continue
        arch = platform["architecture"]
        if arch in platforms:
            raise ValueError(f"Duplicate Linux runtime platform {arch}")
        child = descriptor["digest"]
        if not re.fullmatch(r"sha256:[0-9a-f]{64}", child):
            raise ValueError(f"Invalid manifest digest for {arch}")
        platforms[arch] = child
    if set(platforms) != {"amd64", "arm64"}:
        raise ValueError(f"Unexpected runtime platforms {sorted(platforms)}")
    for arch, child in platforms.items():
        manifest(child)
        print(f"Linux {arch}: {child}")
    path = Path(__file__).resolve().parents[2] / "runtime-lock.json"
    lock = json.loads(path.read_text())
    lock["dockerImages"] = {"core": f"ghcr.io/{PACKAGE}@{digest}"}
    lock["dockerSourceCommit"] = args.revision
    path.write_text(json.dumps(lock, indent=2) + "\n")
    print(lock["dockerImages"]["core"])


if __name__ == "__main__":
    main()
