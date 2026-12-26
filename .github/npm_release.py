"""GitHub release gate. Standard library only; no package code runs in the OIDC job."""
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT.parent / "candidate"
REGISTRY = "https://registry.npmjs.org/"
PACKAGES = {
    "nerax": "storage logger plugin",
    "synax": "sdk core server web cli",
    "synax-plugins": "endpoint-anthropic endpoint-openai provider-anthropic provider-openai-chat provider-openai-responses provider-systemone",
    "cortx": "sdk core client runtime server tui",
    "cortx-plugins": "workspace-tools",
}
UPSTREAM = {
    "nerax": [], "synax": ["nerax"], "synax-plugins": ["nerax", "synax"],
    "cortx": ["nerax", "synax"], "cortx-plugins": ["nerax", "synax", "cortx"],
}
ENV = os.environ


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def run(*args, cwd=ROOT, read=False):
    result = subprocess.run(args, cwd=cwd, check=True, text=True, timeout=1200,
                            stdout=subprocess.PIPE if read else None)
    if read:
        return result.stdout.strip()


def git(*args, cwd=ROOT):
    return run("git", *args, cwd=cwd, read=True)


def load(file):
    return json.loads(file.read_bytes())


def specs(repo, version):
    scope = repo.split("-")[0] + "-ai"
    for leaf in PACKAGES[repo].split():
        directory = leaf if repo.endswith("-plugins") else "packages/" + leaf
        yield f"@{scope}/{leaf}", directory, f"{scope}-{leaf}-{version}.tgz"


def identity(repo, version, name, directory, pkg):
    require(pkg["name"] == name and pkg["version"] == version and not pkg.get("private"), name)
    require(pkg["repository"]["directory"] == directory and
            pkg["repository"]["url"] == f"git+https://github.com/nerax-ai/{repo}.git", name + ": repository")
    require(pkg["license"] == "MIT" and pkg["description"].strip(), name + ": metadata")
    require(pkg.get("publishConfig", {}) in ({}, {"access": "public"}), name + ": publishConfig")


def verify_source(folder, repo, version):
    require(not git("status", "--porcelain", "--ignored", cwd=folder), f"{repo}: non-clean source")
    root = load(folder / "package.json")
    require(root["private"] is True and root["version"] == version, repo + ": workspace")
    dirs = set()
    for name, directory, _ in specs(repo, version):
        identity(repo, version, name, directory, load(folder / directory / "package.json"))
        dirs.add(directory)
    for pattern in root["workspaces"]:
        if pattern.startswith("../"):
            continue
        for manifest in folder.glob(pattern + "/package.json"):
            if not load(manifest).get("private"):
                require(str(manifest.parent.relative_to(folder)) in dirs, f"Unlisted public package: {manifest}")


def event_guard(repo, version, sha, mode):
    require(ENV["GITHUB_REPOSITORY"] == "nerax-ai/" + repo and
            ENV["GITHUB_SHA"] == sha and ENV["GITHUB_SERVER_URL"] == "https://github.com", "Wrong checkout")
    event = ENV["GITHUB_EVENT_NAME"]
    if mode == "verify":
        require(event == "release" and not ENV.get("ACTIONS_ID_TOKEN_REQUEST_URL")
                and not ENV.get("NODE_AUTH_TOKEN"), "Registry verification must be unprivileged")
    if mode in ("publish", "sdk", "bootstrap"):
        require(event == "release" and ENV.get("NPM_PUBLISH_ENABLED") == "true" and
                ENV.get("GITHUB_ACTIONS") == "true" and ENV.get("RUNNER_ENVIRONMENT") == "github-hosted",
                "Only a protected GitHub release job may write")
        if mode == "sdk":
            require(repo == "synax" and ENV.get("NPM_BOOTSTRAP_ENABLED") == "true",
                    "SDK prerequisite only applies to Synax bootstrap")
        if mode in ("publish", "sdk"):
            require(ENV.get("ACTIONS_ID_TOKEN_REQUEST_URL") and ENV.get("ACTIONS_ID_TOKEN_REQUEST_TOKEN")
                    and not ENV.get("NODE_AUTH_TOKEN") and not ENV.get("NPM_TOKEN"), "Expected OIDC only")
        else:
            require(ENV.get("NPM_BOOTSTRAP_ENABLED") == "true" and ENV.get("NODE_AUTH_TOKEN")
                    and not ENV.get("ACTIONS_ID_TOKEN_REQUEST_URL"), "Bootstrap is disabled")
    if event == "release":
        payload = load(Path(ENV["GITHUB_EVENT_PATH"]))
        release = payload["release"]
        tag = "v" + version
        require(payload["action"] == "published" and not release["draft"] and not release["prerelease"]
                and release["tag_name"] == tag and ENV["GITHUB_REF"] == "refs/tags/" + tag,
                "Expected stable GitHub Release " + tag)
        require(git("rev-parse", f"refs/tags/{tag}^{{commit}}") == sha, "Tag drift")
        git("merge-base", "--is-ancestor", sha, "refs/remotes/origin/master")
    else:
        require(event in ("pull_request", "push", "workflow_dispatch"), "Unexpected event")


def inspect(file, repo, version, name, directory):
    require(file.is_file() and not file.is_symlink() and file.stat().st_size <= 1048576, file.name)
    with tarfile.open(file, "r:gz") as tar:
        paths = set()
        for entry in tar:
            path = entry.name.removeprefix("package/")
            require(entry.name.startswith("package/") and entry.isfile() and path not in paths and
                    not set(path.split("/")) & {"", ".", ".."} and "\\" not in path, entry.name)
            require(path in {"package.json", "README.md", "LICENSE", "manifest.json"} or
                    (path.startswith("dist/") and not re.search(r"(/\.|\.map$|\.pem$|\.key$|\.p12$|/node_modules/)", path, re.I)), path)
            paths.add(path)
        pkg = json.load(tar.extractfile("package/package.json"))
        identity(repo, version, name, directory, pkg)
        required = {"README.md", "LICENSE"}
        if name == "@synax-ai/web":
            required.update(["dist/index.html", "dist/dashboard.js", "dist/styles.css"])
        if repo.endswith("-plugins"):
            manifest = json.load(tar.extractfile("package/manifest.json"))
            require((manifest["id"], manifest["version"]) == (name, version), "Plugin identity")
            required.add(manifest["runtime"]["main"])
        def entries(value):
            if isinstance(value, dict):
                for field in value.values():
                    yield from entries(field)
            else:
                yield value.removeprefix("./")
        for value in (pkg["main"], pkg["types"], pkg["exports"], pkg.get("bin", {})):
            required.update(entries(value))
        require(required <= paths, f"{name}: missing {required - paths}")
        require(not pkg.get("overrides") and not pkg.get("resolutions"), name + ": workspace overrides")
        for key in ("dependencies", "devDependencies", "peerDependencies", "optionalDependencies"):
            for dep, spec in pkg.get(key, {}).items():
                require(not re.search(r"workspace:|file:|link:|/|\\", spec) and not dep.startswith("@cortx/"),
                        f"{name}: unsafe {dep}@{spec}")
    return "sha512-" + base64.b64encode(hashlib.sha512(file.read_bytes()).digest()).decode()


def pack(folder, destination, repo, version):
    result = {}
    for name, directory, filename in specs(repo, version):
        run("bun", "--no-env-file", "pm", "pack", "--ignore-scripts", "--quiet",
            "--destination", destination, cwd=folder / directory)
        file = destination / filename
        sri = inspect(file, repo, version, name, directory)
        dry = json.loads(run("npm", "publish", file, "--dry-run", "--offline", "--json",
                             "--access=public", "--ignore-scripts", cwd=destination, read=True))
        record = dry.get(name, dry)
        require(record["id"] == f"{name}@{version}" and record["integrity"] == sri, "npm pack drift")
        result[name] = sri
    return result


def smoke(directory, packages, installs):
    directory.mkdir()
    (directory / "package.json").write_text('{"private":true}')
    run("npm", "install", "--ignore-scripts", "--no-audit", "--no-fund", "--registry=" + REGISTRY,
        "--package-lock=true", *installs, cwd=directory)
    installed = load(directory / "package-lock.json")["packages"]
    for name, sri in packages.items():
        require(installed["node_modules/" + name]["integrity"] == sri, name + ": installed bytes differ")
    for name in packages:
        run("node", "--input-type=module", "-e", f"await import('{name}')", cwd=directory)
        run("bun", "--no-env-file", "-e", f"await import('{name}')", cwd=directory)
    for name, cli in [("@synax-ai/cli", "synax"), ("@cortx-ai/tui", "cortx")]:
        if name in packages:
            run(directory / "node_modules/.bin" / cli, "--help", cwd=directory)


def fingerprint(folder, tree="HEAD"):
    # Test dependencies may point back at the host. Exclude workflow metadata
    # to avoid a circular lock; retain every build input, including bun.lock.
    listing = subprocess.check_output(["git", "ls-tree", "-z", tree], cwd=folder)
    return hashlib.sha256(b"".join(line + b"\0" for line in listing.split(b"\0")
                                 if line and not line.endswith(b"\t.github"))).hexdigest()


def compile_source(folder):
    run("bun", "--no-env-file", "install", "--frozen-lockfile", "--ignore-scripts", cwd=folder)
    run("bun", "--no-env-file", "run", "build", cwd=folder)


def build(repo, version, sha, tmp):
    require(run("bun", "--version", read=True) == "1.3.14", "Unexpected Bun")
    OUT.mkdir()
    deps = tmp / "dependencies"
    deps.mkdir()
    pins = load(ROOT / ".github/npm-sources.json")
    fixtures = ["cortx-plugins"] if repo == "cortx" else []
    require(set(pins) == set(UPSTREAM[repo] + fixtures), "Wrong upstream inventory")
    sources, packages = {}, {}
    for current in [*UPSTREAM[repo], repo, *fixtures]:
        folder = ROOT.parent / current
        if current != repo:
            ref = "v" + version if ENV["GITHUB_EVENT_NAME"] == "release" else "master"
            run("git", "clone", "--depth=1", "--branch", ref, "--single-branch",
                f"https://github.com/nerax-ai/{current}.git", folder)
            require(fingerprint(folder) == pins[current], current + ": source drift")
            if ENV["GITHUB_EVENT_NAME"] == "release":
                require(git("rev-parse", "HEAD", cwd=folder) ==
                        git("rev-parse", f"refs/tags/{ref}^{{commit}}", cwd=folder), "Expected upstream tag")
        sources[current] = git("rev-parse", "HEAD", cwd=folder)
        verify_source(folder, current, version)
        compile_source(folder)
        git("diff", "--exit-code", "HEAD", cwd=folder)
    # Cortx exercises actual plugin HTTP routes. The fixture is never shipped with the host.
    if repo == "synax":
        # Use the hosted runner's Chrome; keep test-only dependencies out of the workspace.
        run("npm", "install", "--ignore-scripts", "--no-audit", "--no-fund", "playwright-core@1.61.1", cwd=tmp)
        ENV["SYNAX_PLAYWRIGHT_MODULE"] = str(tmp / "node_modules/playwright-core/index.mjs")
    run("bun", "--no-env-file", "test")
    git("diff", "--exit-code", "HEAD")
    for current in [*UPSTREAM[repo], repo]:
        folder = ROOT.parent / current
        batch = pack(folder, OUT if current == repo else deps, current, version)
        packages.update(batch)
    smoke(tmp / "consumer", packages, sorted(deps.glob("*.tgz")) + sorted(OUT.glob("*.tgz")))
    proof = OUT / "manifest.json"
    proof.write_text(json.dumps(dict(repository=repo, version=version, sha=sha, sources=sources,
                                     packages=batch), indent=2) + "\n")
    digest = hashlib.sha256(proof.read_bytes()).hexdigest()
    with open(ENV["GITHUB_OUTPUT"], "a") as stream:
        print("manifest=" + digest, file=stream)
    print(proof.read_text())


def registry(name):
    req = urllib.request.Request(REGISTRY + name.replace("/", "%2f"), headers={"Cache-Control": "no-cache"})
    try:
        with urllib.request.urlopen(req, timeout=20) as response:
            return json.load(response)
    except urllib.error.HTTPError as e:
        if e.code == 404:
            return {}
        raise


def pending(data, name, version, sri):
    versions = data.get("versions", {})
    if version in versions:
        require(versions[version]["dist"]["integrity"] == sri, name + ": existing version differs")
        return False
    latest = data.get("dist-tags", {}).get("latest")
    if latest:
        require(stable(latest) and tuple(map(int, latest.split("."))) < tuple(map(int, version.split("."))),
                name + ": would roll back latest")
    return True


def verify_artifact(repo, version, sha):
    proof = OUT / "manifest.json"
    require(hashlib.sha256(proof.read_bytes()).hexdigest() == ENV["MANIFEST_SHA256"], "Manifest drift")
    data = load(proof)
    require((data["repository"], data["version"], data["sha"]) == (repo, version, sha) and
            data["sources"][repo] == sha, "Wrong release artifact")
    expected = list(specs(repo, version))
    require(set(p.name for p in OUT.iterdir()) == {"manifest.json", *(f for _, _, f in expected)}, "Bundle drift")
    checked = {name: inspect(OUT / filename, repo, version, name, directory)
               for name, directory, filename in expected}
    require(data["packages"] == checked, "Package drift")
    return checked


def release(repo, version, sha, tmp, mode):
    checked = verify_artifact(repo, version, sha)
    for upstream in UPSTREAM[repo]:
        for name, _, _ in specs(upstream, version):
            require(version in registry(name).get("versions", {}), f"Publish {name}@{version} first")
    todo, missing = [], []
    for name, _, filename in specs(repo, version):
        data = registry(name)
        if not data:
            missing.append((name, filename))
        elif pending(data, name, version, checked[name]):
            todo.append((name, filename))
        else:
            print("Already published with matching integrity:", name)
    if repo == "synax" and mode in ("bootstrap", "sdk"):
        require(all(name == "@synax-ai/web" for name, _ in missing), "Unexpected missing Synax package")
        if mode == "sdk":
            # The Web package needs the exact SDK before npm can accept its first release.
            todo = [(name, file) for name, file in todo if name == "@synax-ai/sdk" and missing]
        else:
            require(not any(name == "@synax-ai/sdk" for name, _ in todo), "Publish the matching SDK first")
    if mode == "bootstrap":
        # Separate, opt-in job: no OIDC, no direct publish, no credential in the artifact.
        Path(ENV["NPM_CONFIG_USERCONFIG"]).write_text("//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}\n")
        for name, filename in missing:
            run("npm", "stage", "publish", OUT / filename, "--registry=" + REGISTRY,
                "--access=public", "--ignore-scripts", "--tag=latest", cwd=tmp)
            print("Approve the staged artifact on npm before authorizing the npm environment:", name)
        return
    if mode != "sdk":
        require(not missing, "Finish first-package staging and approval first: " + str(missing))
    for name, filename in todo:
        run("npm", "publish", OUT / filename, "--registry=" + REGISTRY, "--ignore-scripts",
            "--access=public", "--tag=latest", "--provenance", cwd=tmp)
        for delay in (1, 2, 4, 8, 16, 32):
            time.sleep(delay)
            if not pending(registry(name), name, version, checked[name]):
                print("Verified:", name, version)
                break
        else:
            raise RuntimeError(f"Registry confirmation pending: {name}; do not overwrite")


def stable(version):
    return re.fullmatch(r"(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}", version)


def main(mode):
    repo, version, sha = ROOT.name, load(ROOT / "package.json")["version"], git("rev-parse", "HEAD")
    require(repo in PACKAGES and stable(version), "Unknown release")
    require(mode in ("build", "bootstrap", "sdk", "publish", "verify"), "Unknown operation")
    event_guard(repo, version, sha, mode)
    with tempfile.TemporaryDirectory() as scratch:
        tmp = Path(scratch)
        ENV.update(BUN_INSTALL_CACHE_DIR=str(tmp / "bun"), NPM_CONFIG_CACHE=str(tmp / "npm"),
                   NPM_CONFIG_USERCONFIG=str(tmp / "empty.npmrc"), NPM_CONFIG_REGISTRY=REGISTRY)
        require(run("node", "-v", read=True) == "v24.24.0" and
                run("npm", "-v", read=True) == "11.21.3", "Unexpected Node or npm")
        if mode == "build":
            build(repo, version, sha, tmp)
        elif mode == "verify":
            checked = verify_artifact(repo, version, sha)
            smoke(tmp / "public", checked, [f"{name}@{version}" for name in checked])
        else:
            release(repo, version, sha, tmp, mode)


if __name__ == "__main__":
    main(*sys.argv[1:])
