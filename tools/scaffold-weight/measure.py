#!/usr/bin/env python3
"""Deterministic scaffold weight and single-file ablation measurement."""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile

GENERIC_BASENAMES = {
    "README.md",
    "index.json",
    "INDEX.md",
    "SKILL.md",
    "config.json",
    "log.md",
    "plan.md",
    "task.md",
    "roadmap.md",
    "structure.md",
    "spec.md",
}
SEARCH_WORDS = ["test", "config", "session", "error", "plan"]


def clean_env() -> dict[str, str]:
    env = os.environ.copy()
    for key in list(env):
        if key == "CI" or key.startswith("AFOL_") or key.startswith("GIT_"):
            env.pop(key, None)
    return env


def run(
    command: list[str],
    cwd: Path,
    check: bool = False,
    env: dict[str, str] | None = None,
) -> subprocess.CompletedProcess[str]:
    result = subprocess.run(
        command,
        cwd=cwd,
        env=env or clean_env(),
        text=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    if check and result.returncode != 0:
        raise RuntimeError(
            f"{command} exited {result.returncode}\nstdout={result.stdout}\nstderr={result.stderr}"
        )
    return result


def project_files(root: Path) -> dict[str, int]:
    files: dict[str, int] = {}
    for path in root.rglob("*"):
        if not path.is_file():
            continue
        rel = path.relative_to(root).as_posix()
        if rel == "app.ts" or rel.startswith(".git/"):
            continue
        files[rel] = path.stat().st_size
    return files


def mention(text: str, rel: str) -> bool:
    if rel in text:
        return True
    base = Path(rel).name
    if base in GENERIC_BASENAMES:
        return False
    return (
        re.search(
            r"(?<![A-Za-z0-9_-])" + re.escape(base) + r"(?![A-Za-z0-9_-])",
            text,
        )
        is not None
    )


def skill_container_name(rel: str) -> str:
    parts = rel.split("/")
    if len(parts) >= 4 and parts[:2] == [".agents", "skills"]:
        return parts[2]
    return ""


def token_mention(text: str, token: str) -> bool:
    return (
        re.search(
            r"(?<![A-Za-z0-9_-])" + re.escape(token) + r"(?![A-Za-z0-9_-])",
            text,
        )
        is not None
    )


def guidance_mention(text: str, rel: str) -> bool:
    if mention(text, rel):
        return True
    skill = skill_container_name(rel)
    return bool(skill and token_mention(text, skill))


def mechanical_inventory_path(rel: str) -> bool:
    return rel.startswith(".afol/data/index/") or rel == ".agents/lock.json"


def read_text(path: Path) -> str:
    try:
        return path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return ""


def copy_project(source: Path, target: Path) -> None:
    shutil.copytree(source, target, symlinks=True, dirs_exist_ok=True)


def strict_result(cli: Path, root: Path, bun: str) -> dict[str, object]:
    result = run(
        [bun, str(cli), "v", "--strict", "--json"],
        root,
    )
    failing: list[str] = []
    parse_error = False
    try:
        payload = json.loads(result.stdout)
        failing = [
            check["id"]
            for check in payload.get("report", {}).get("checks", [])
            if not check.get("ok")
        ]
    except Exception:
        parse_error = True
    return {
        "exit_code": result.returncode,
        "failing_check_ids": failing,
        "json_parse_error": parse_error,
    }


def lifecycle_result(cli: Path, root: Path, bun: str) -> dict[str, int]:
    (root / "app.ts").write_text("export const value = 1;\n", encoding="utf-8")
    commands = [
        ["n", "weight-probe", "-t", "synthetic", "--no-spec-required", "--reason", "synthetic"],
        ["st", "T-01"],
        ["d", "T-01", "-x", "test -f app.ts"],
        ["c"],
    ]
    exits: dict[str, int] = {}
    for command in commands:
        result = run([bun, str(cli), *command], root)
        exits[command[0]] = result.returncode
    return exits


def collect_help_text(cli: Path, root: Path, repo: Path, bun: str) -> str:
    registry = (repo / "cli/registry.ts").read_text(encoding="utf-8")
    commands = sorted(set(re.findall(r'^\t\tcommand: "([^"]+)"', registry, re.M)))
    chunks = []
    for args in [["--help"], ["help"], ["help", "--for", "execution"]]:
        chunks.append(run([bun, str(cli), *args], root).stdout)
    for command in commands:
        chunks.append(run([bun, str(cli), "help", command], root).stdout)
    return "\n".join(chunks)


def collect_cli_text(repo: Path) -> str:
    chunks: list[str] = []
    for path in sorted((repo / "cli").rglob("*.ts")):
        rel = path.relative_to(repo).as_posix()
        if rel == "cli/generated/template.ts" or rel.startswith("cli/tests/"):
            continue
        chunks.append(read_text(path))
    return "\n".join(chunks)



def update_preserves_custom_agents(cli: Path, baseline: Path, bun: str) -> dict[str, object]:
    case = copy_baseline_project(baseline)
    try:
        with (case / "AGENTS.md").open("a", encoding="utf-8") as handle:
            handle.write("\ncustom\n")
        result = run(
            [bun, str(cli), "update", "check", "--json", "--verbose"],
            case,
        )
        operation: dict[str, object] = {}
        try:
            payload = json.loads(result.stdout)
            operation = next(
                (
                    item
                    for item in payload.get("data", {}).get("operations", [])
                    if item.get("path") == "AGENTS.md"
                ),
                {},
            )
        except Exception:
            pass
        return {
            "exit_code": result.returncode,
            "operation_kind": operation.get("kind", ""),
            "owner": operation.get("owner", ""),
            "reason": operation.get("reason", ""),
        }
    finally:
        shutil.rmtree(case, ignore_errors=True)

def copy_baseline_project(source: Path) -> Path:
    target = Path(tempfile.mkdtemp(prefix="scaffold-weight-case-"))
    copy_project(source, target)
    return target


def measure(repo: Path) -> dict[str, object]:
    bun = shutil.which("bun") or "bun"
    cli = repo / "cli/main.ts"
    baseline = Path(tempfile.mkdtemp(prefix="scaffold-weight-baseline-"))
    try:
        run(["git", "init", "-q"], baseline, check=True)
        before = project_files(baseline)
        init = run([bun, str(cli), "init"], baseline, check=True)
        after = project_files(baseline)
        installed = {path: size for path, size in after.items() if path not in before}
        installed_paths = sorted(installed)

        baseline_strict = strict_result(cli, baseline, bun)
        baseline_loop_case = copy_baseline_project(baseline)
        try:
            baseline_loop = lifecycle_result(cli, baseline_loop_case, bun)
        finally:
            shutil.rmtree(baseline_loop_case, ignore_errors=True)
        if baseline_strict["exit_code"] != 0 or any(baseline_loop.values()):
            raise RuntimeError(
                f"baseline does not pass: strict={baseline_strict} loop={baseline_loop}"
            )

        config_case = copy_baseline_project(baseline)
        try:
            (config_case / ".afol/config.json").unlink()
            config_control = strict_result(cli, config_case, bun)
        finally:
            shutil.rmtree(config_case, ignore_errors=True)
        if config_control["exit_code"] == 0:
            raise RuntimeError(f"config deletion control was not detected: {config_control}")

        agents_source = repo / "src/project-template/AGENTS.md"
        agents_source_text = agents_source.read_text(encoding="utf-8")
        registry_text = (repo / "cli/registry.ts").read_text(encoding="utf-8")
        init_block = registry_text.split('command: "init"', 1)[1].split('command: "start"', 1)[0]
        wiki_fact_check = {
            "template_source_exists": (repo / "src/project-template").is_dir(),
            "default_template_files_export_exists": "DEFAULT_TEMPLATE_FILES" in (repo / "cli/generated/template.ts").read_text(encoding="utf-8"),
            "agents_md_lines": len(agents_source_text.splitlines()),
            "agents_md_bytes": len(agents_source_text.encode("utf-8")),
            "no_lite_install_profile_observed": "lite" not in init_block.lower() and "profile" not in init_block.lower(),
            "update_custom_agents_md": update_preserves_custom_agents(cli, baseline, bun),
        }

        agents_text = read_text(baseline / "AGENTS.md")
        help_text = collect_help_text(cli, baseline, repo, bun)
        cli_text = collect_cli_text(repo)
        scaffold_texts = {
            path: read_text(baseline / path)
            for path in installed_paths
        }

        noise: dict[str, dict[str, object]] = {}
        for word in SEARCH_WORDS:
            result = run(
                [
                    "rg",
                    "--hidden",
                    "--no-ignore",
                    "-l",
                    "-F",
                    word,
                    "-g",
                    "!.git/**",
                    ".",
                ],
                baseline,
            )
            paths = sorted(
                path[2:] if path.startswith("./") else path
                for path in result.stdout.splitlines()
                if (path[2:] if path.startswith("./") else path) in installed
            )
            noise[word] = {"count": len(paths), "paths": paths}

        ablations: list[dict[str, object]] = []
        for rel in installed_paths:
            case = copy_baseline_project(baseline)
            try:
                (case / rel).unlink()
                strict = strict_result(cli, case, bun)
                loop = lifecycle_result(cli, case, bun)
                ablations.append({
                    "path": rel,
                    "strict": strict,
                    "loop_exit_codes": loop,
                    "loop_failed": any(loop.values()),
                    "failed": strict["exit_code"] != 0 or any(loop.values()),
                })
            finally:
                shutil.rmtree(case, ignore_errors=True)

        rows: list[dict[str, object]] = []
        ablation_by_path = {row["path"]: row for row in ablations}
        for rel in installed_paths:
            other_refs = sorted(
                other
                for other, text in scaffold_texts.items()
                if other != rel and guidance_mention(text, rel)
            )
            content_refs = [
                other for other in other_refs if not mechanical_inventory_path(other)
            ]
            row = {
                "path": rel,
                "bytes": installed[rel],
                "named_in_agents_md": mention(agents_text, rel),
                "named_in_help": mention(help_text, rel),
                "named_in_cli_source": mention(cli_text, rel),
                "guidance_referenced_in_agents_md": guidance_mention(agents_text, rel),
                "guidance_referenced_in_help": guidance_mention(help_text, rel),
                "guidance_referenced_in_cli_source": guidance_mention(cli_text, rel),
                "referenced_by_scaffold_files": other_refs,
                "referenced_by_content_scaffold_files": content_refs,
                "ablation": ablation_by_path[rel],
            }
            rows.append(row)

        for row in rows:
            failed = bool(row["ablation"]["failed"])
            guided = bool(
                row["guidance_referenced_in_agents_md"]
                or row["guidance_referenced_in_help"]
                or row["guidance_referenced_in_cli_source"]
            )
            if failed:
                group = "needed"
            elif guided:
                group = "guided"
            elif row["referenced_by_content_scaffold_files"]:
                group = "referenced_only_by_scaffold"
            else:
                group = "unreferenced"
            row["group"] = group

        groups: dict[str, dict[str, object]] = {}
        for group in ["needed", "guided", "referenced_only_by_scaffold", "unreferenced"]:
            members = [row for row in rows if row["group"] == group]
            groups[group] = {
                "count": len(members),
                "bytes": sum(int(row["bytes"]) for row in members),
                "paths": [row["path"] for row in members],
            }

        return {
            "schema_version": "afol_scaffold_weight_measurement_v1",
            "measurement_type": "deterministic synthetic file ablation; no model behavior is measured",
            "repo_base_sha": run(["git", "rev-parse", "HEAD"], repo, check=True).stdout.strip(),
            "init_summary": re.sub(
                r"target=\S+",
                "target=<temporary-project>",
                init.stdout.strip().splitlines()[0] if init.stdout.strip() else "",
            ),
            "installed_file_count": len(installed_paths),
            "installed_bytes": sum(installed.values()),
            "files": rows,
            "groups": groups,
            "search_noise": noise,
            "wiki_fact_check": wiki_fact_check,
            "baseline": {
                "strict": baseline_strict,
                "loop_exit_codes": baseline_loop,
            },
            "config_delete_control": config_control,
            "definitions": {
                "installed_files": "files created by afol init in an otherwise empty git project; generated indexes and .gitignore are included; app.ts is added only after strict validation in each lifecycle copy",
                "mention": "exact project-relative path, or token-bound basename except generic/common file names",
                "content_scaffold_references": "references from other installed files, excluding generated .afol/data/index inventories and .agents/lock.json; raw references including those mechanical inventories are also recorded",
                "guided_grouping_note": "the guided group uses CLI-source mention as an upper-bound proxy for user-facing error or diagnostic guidance because CLI source does not statically label every string; files inside .agents/skills/<name>/ also count when that exact skill name is referenced",
                "cli_source": "cli/**/*.ts excluding cli/generated/template.ts and cli/tests",
                "needed": "strict validation or any lifecycle command exits nonzero after deleting only this file",
                "guided": "not needed, but named by AGENTS.md, collected afol help output, or CLI source outside the embedded template list",
                "referenced_only_by_scaffold": "not needed or guided, but named by at least one other installed scaffold file",
                "unreferenced": "none of the above",
                "ablation_reset": "each deletion ran in a fresh copy of the pristine baseline, equivalent to restoring every file before the next case",
                "search_noise": "case-sensitive fixed-string rg -l count over installed files, including hidden files and excluding .git",
            },
        }
    finally:
        shutil.rmtree(baseline, ignore_errors=True)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--repo", type=Path, default=Path(__file__).resolve().parents[2])
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    result = measure(args.repo.resolve())
    args.out.write_text(json.dumps(result, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    print(
        json.dumps(
            {
                "installed_file_count": result["installed_file_count"],
                "installed_bytes": result["installed_bytes"],
                "groups": {
                    key: {"count": value["count"], "bytes": value["bytes"]}
                    for key, value in result["groups"].items()
                },
                "search_noise": {
                    key: value["count"] for key, value in result["search_noise"].items()
                },
            },
            indent=2,
            sort_keys=True,
        )
    )


if __name__ == "__main__":
    main()
