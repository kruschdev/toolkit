from __future__ import annotations

import math
import os
from pathlib import Path

import pytest

from krusch_toolkit.quality_gates import (
    DeterministicStepMeter,
    create_deterministic_step_meter,
    evaluate_snapshot_update_command,
    inspect_recursive_delete_symlinks,
)


class TestEvaluateSnapshotUpdateCommand:
    def test_empty_and_non_string_commands_allowed(self) -> None:
        for candidate in ("", "   ", None, 123):
            res = evaluate_snapshot_update_command(candidate)  # type: ignore[arg-type]
            assert res == {
                "allowed": True,
                "code": None,
                "runner": None,
                "filter": None,
                "files": [],
                "reason": None,
                "corrective_prompt": None,
            }

    @pytest.mark.parametrize(
        ("cmd", "runner", "expected_filter", "expected_files"),
        [
            ('vitest -u -t "renders floorplan"', "vitest", "renders floorplan", []),
            (
                'npx vitest run --update --testNamePattern="svg header" src/render.test.ts',
                "vitest",
                "svg header",
                ["src/render.test.ts"],
            ),
            (
                "bunx vitest --update=true -t=polygon tests/poly.spec.ts",
                "vitest",
                "polygon",
                ["tests/poly.spec.ts"],
            ),
            ('npm test -- -u -t "wall snap"', "vitest", "wall snap", []),
            (
                "npm --prefix packages/compiler run test -- --update -t lexer src/lexer.test.ts",
                "vitest",
                "lexer",
                ["src/lexer.test.ts"],
            ),
            ("pnpm --filter @arch/ui vitest -u -t modal", "vitest", "modal", []),
            (
                'npx jest --updateSnapshot --testNamePattern "auth token" src/auth.test.js',
                "jest",
                "auth token",
                ["src/auth.test.js"],
            ),
            (
                'pytest --snapshot-update -k "test_room_bounds" tests/test_room.py',
                "pytest",
                "test_room_bounds",
                ["tests/test_room.py"],
            ),
            ("python -m pytest --snapshot-update -k=test_door", "pytest", "test_door", []),
            (
                "uv run pytest --snapshot-update -ktest_window tests/test_win.py",
                "pytest",
                "test_window",
                ["tests/test_win.py"],
            ),
        ],
    )
    def test_blocks_filtered_snapshot_updates(
        self, cmd: str, runner: str, expected_filter: str, expected_files: list[str]
    ) -> None:
        res = evaluate_snapshot_update_command(cmd)
        assert res["allowed"] is False
        assert res["code"] == "SNAPSHOT_FILTERED_UPDATE"
        assert res["runner"] == runner
        assert res["filter"] == expected_filter
        assert res["files"] == expected_files
        assert isinstance(res["reason"], str) and len(res["reason"]) > 0
        assert isinstance(res["corrective_prompt"], str) and len(res["corrective_prompt"]) > 0

    def test_allows_unfiltered_updates_and_update_false(self) -> None:
        unfiltered = evaluate_snapshot_update_command("npx vitest run -u src/a.test.ts")
        assert unfiltered["allowed"] is True
        assert unfiltered["runner"] == "vitest"
        assert unfiltered["filter"] is None
        assert unfiltered["files"] == ["src/a.test.ts"]

        filter_only = evaluate_snapshot_update_command('pytest -k "test_wall" tests/test_wall.py')
        assert filter_only["allowed"] is True
        assert filter_only["runner"] == "pytest"
        assert filter_only["filter"] == "test_wall"

        update_false = evaluate_snapshot_update_command('vitest --update=false -t "wall"')
        assert update_false["allowed"] is True
        assert update_false["runner"] == "vitest"
        assert update_false["filter"] == "wall"

    def test_ignores_quotes_comments_and_heredocs(self) -> None:
        assert evaluate_snapshot_update_command('echo "vitest -u -t foo"')["allowed"] is True
        assert evaluate_snapshot_update_command('git commit -m "vitest -u -t foo"')["allowed"] is True
        assert evaluate_snapshot_update_command("vitest -u src/a.test.ts # -t commented")["allowed"] is True

        heredoc_cmd = "\n".join(
            [
                "cat <<'EOF' > notes.md",
                'npx vitest -u -t "inside heredoc"',
                'pytest --snapshot-update -k "also inside heredoc"',
                "EOF",
                "npx vitest -u src/real.test.ts",
            ]
        )
        heredoc_res = evaluate_snapshot_update_command(heredoc_cmd)
        assert heredoc_res["allowed"] is True
        assert heredoc_res["runner"] == "vitest"
        assert heredoc_res["files"] == ["src/real.test.ts"]

        hash_in_quotes = evaluate_snapshot_update_command('vitest -u -t "issue #42"')
        assert hash_in_quotes["allowed"] is False
        assert hash_in_quotes["filter"] == "issue #42"

    def test_detects_pipelines_subshells_and_nested_shell(self) -> None:
        assert evaluate_snapshot_update_command('npm run build && npx vitest -u -t "partial"')["allowed"] is False
        assert evaluate_snapshot_update_command('(cd packages/core && vitest -u -t "partial")')["allowed"] is False
        assert evaluate_snapshot_update_command('bash -lc "pytest --snapshot-update -k test_one"')["allowed"] is False

    def test_value_taking_flags_and_allowed_scoped_updates(self) -> None:
        cmd = (
            'npx vitest -c vitest.custom.ts --project unit --reporter dot --pool threads '
            '--exclude e2e -u -t "exact case" src/target.test.ts'
        )
        blocked = evaluate_snapshot_update_command(cmd)
        assert blocked["allowed"] is False
        assert blocked["files"] == ["src/target.test.ts"]

        scoped_ok = evaluate_snapshot_update_command(
            cmd,
            allowed_scoped_updates=[{"fileSubstring": "src/target.test.ts", "filter": "exact case"}],
        )
        assert scoped_ok["allowed"] is True
        assert scoped_ok["files"] == ["src/target.test.ts"]

        mixed_files = evaluate_snapshot_update_command(
            f"{cmd} src/other.test.ts",
            allowed_scoped_updates=[{"file_substring": "src/target.test.ts", "filter": "exact case"}],
        )
        assert mixed_files["allowed"] is False

        suite_wide = evaluate_snapshot_update_command(
            'npx vitest -u -t "exact case"',
            allowed_scoped_updates=[{"file_substring": "src/target.test.ts", "filter": "exact case"}],
        )
        assert suite_wide["allowed"] is False

        # WS1-O3: posixpath.normpath prevents traversal spoofing of allowed_scoped_updates
        spoofed = evaluate_snapshot_update_command(
            'npx vitest -u -t "exact case" src/target.test.ts/../../src/other.test.ts',
            allowed_scoped_updates=[{"file_substring": "src/target.test.ts", "filter": "exact case"}],
        )
        assert spoofed["allowed"] is False

        # WS1-C1: options mapping, None, and TypeError on non-mapping
        assert evaluate_snapshot_update_command("vitest -u src/a.test.ts", None)["allowed"] is True
        assert (
            evaluate_snapshot_update_command(
                'npx vitest -u -t "exact case" src/target.test.ts',
                {"allowedScopedUpdates": [{"fileSubstring": "src/target.test.ts", "filter": "exact case"}]},
            )["allowed"]
            is True
        )
        with pytest.raises(TypeError):
            evaluate_snapshot_update_command("vitest -u", [])  # type: ignore[arg-type]

    def test_ws1_b1_double_quoted_command_substitution_and_escaped_backticks(self) -> None:
        dbl_dollar = evaluate_snapshot_update_command('OUT="$(vitest -u -t "issue #42")"')
        assert dbl_dollar["allowed"] is False
        assert dbl_dollar["runner"] == "vitest"
        assert dbl_dollar["filter"] == "issue #42"

        dbl_backtick = evaluate_snapshot_update_command('OUT="`vitest -u -t \\"foo\\"`"')
        assert dbl_backtick["allowed"] is False
        assert dbl_backtick["runner"] == "vitest"
        assert dbl_backtick["filter"] == "foo"

        nested_bt = evaluate_snapshot_update_command("X=`echo \\`vitest -u -t nested_bt\\``")
        assert nested_bt["allowed"] is False
        assert nested_bt["filter"] == "nested_bt"

        pwsh_dollar = evaluate_snapshot_update_command(
            '$out = "$(vitest -u -t pwsh_sub)"', shell="powershell"
        )
        assert pwsh_dollar["allowed"] is False
        assert pwsh_dollar["filter"] == "pwsh_sub"

        assert evaluate_snapshot_update_command('echo "\\$(vitest -u -t literal)"')["allowed"] is True

    @pytest.mark.parametrize(
        ("cmd", "runner", "expected_filter"),
        [
            ("vitest -u -tfoo", "vitest", "foo"),
            ("vitest -ut foo", "vitest", "foo"),
            ("vitest -utfoo", "vitest", "foo"),
            ("vitest -tu foo", "vitest", "foo"),
            ("vitest -wu -t foo", "vitest", "foo"),
            ("vitest -w -u -t foo", "vitest", "foo"),
            ("jest -iu -t foo", "jest", "foo"),
            ("jest -w 4 -u -t foo", "jest", "foo"),
            ('vitest --update-snapshots --test-name-pattern="bar"', "vitest", "bar"),
            ("vitest --update-snapshots=true --test-name-pattern bar", "vitest", "bar"),
            ("vitest --update-snapshot -t bar", "vitest", "bar"),
            ("pytest --cov --snapshot-update -k foo", "pytest", "foo"),
            ("pytest -vk test_alpha --snapshot-update", "pytest", "test_alpha"),
            ("pytest -xvktest_beta --snapshot-update", "pytest", "test_beta"),
        ],
    )
    def test_ws1_b2_short_clusters_runner_w_and_value_flag_guards(
        self, cmd: str, runner: str, expected_filter: str
    ) -> None:
        res = evaluate_snapshot_update_command(cmd)
        assert res["allowed"] is False
        assert res["runner"] == runner
        assert res["filter"] == expected_filter
        assert res["files"] == []

    @pytest.mark.parametrize(
        ("cmd", "runner", "expected_filter"),
        [
            ("bun test -u -t foo", "bun", "foo"),
            ("bun test --update-snapshots -t foo", "bun", "foo"),
            ("bun run test -- -u -t foo", "bun", "foo"),
            ("bun x vitest -u -t foo", "vitest", "foo"),
            ("npx vitest@latest -u -t foo", "vitest", "foo"),
            ("pnpm dlx jest@29.7.0 -u -t foo", "jest", "foo"),
            ("npm test --silent -- -u -t foo", "vitest", "foo"),
            ("npm test -w @arch/ui -- -u -t foo", "vitest", "foo"),
            ("pnpm run --filter @arch/ui test -u -t modal", "vitest", "modal"),
            ("timeout -k 5s --signal TERM --preserve-status 30s vitest -u -t foo", "vitest", "foo"),
            ("nice -n 10 command -p time -p nohup vitest -u -t foo", "vitest", "foo"),
            ('bash -o pipefail -c "vitest -u -t foo"', "vitest", "foo"),
            ('bash -cl "vitest -u -t foo"', "vitest", "foo"),
            ('sh -ce "pytest --snapshot-update -k test_eval"', "pytest", "test_eval"),
            ('eval "vitest -u -t eval_case"', "vitest", "eval_case"),
        ],
    )
    def test_ws1_b3_bun_version_specs_npm_flags_and_shell_wrappers(
        self, cmd: str, runner: str, expected_filter: str
    ) -> None:
        res = evaluate_snapshot_update_command(cmd)
        assert res["allowed"] is False
        assert res["runner"] == runner
        assert res["filter"] == expected_filter

        assert evaluate_snapshot_update_command("command -v vitest")["allowed"] is True

    @pytest.mark.parametrize(
        ("cmd", "runner", "expected_filter"),
        [
            ('OUT="$(echo "$(vitest -u -t "nested dq")")"', "vitest", "nested dq"),
            ('OUT="$(echo `echo ")"` && vitest -u -t bt_in_dp)"', "vitest", "bt_in_dp"),
            ('OUT="$(echo "`echo \\"a)b\\"`" && vitest -u -t bt_dq)"', "vitest", "bt_dq"),
            ("pnpm -r test -- -u -t foo", "vitest", "foo"),
            ("pnpm -r vitest -u -t foo", "vitest", "foo"),
            ("pnpm -w test -- -u -t foo", "vitest", "foo"),
            ("pnpm run -w test -- -u -t foo", "vitest", "foo"),
            ("pnpm --workspace-root test -- -u -t foo", "vitest", "foo"),
            ("bun -r ./preload.ts test -u -t foo", "bun", "foo"),
            ("node -r ts-node/register ./node_modules/.bin/jest -u -t foo", "jest", "foo"),
            ("jest --updateSnapshots -t foo", "jest", "foo"),
            ("vitest --updateSnapshots=true -t foo", "vitest", "foo"),
            ("vitest --updateSnapshots=1 -t foo", "vitest", "foo"),
            ("pytest --snapshot-update=true -k foo", "pytest", "foo"),
            ("pytest --snapshot-update=1 -k foo", "pytest", "foo"),
            ("npm test -- --snapshot-update=1 -k foo", "pytest", "foo"),
            ("npm test -- --updateSnapshots=1 -t foo", "jest", "foo"),
            (
                "sudo --user root --group=wheel --command-timeout 30 --chdir packages/ui vitest -u -t sudo_long",
                "vitest",
                "sudo_long",
            ),
        ],
    )
    def test_phase4_delta_nested_subst_pnpm_flags_sudo_and_update_variants(
        self, cmd: str, runner: str, expected_filter: str
    ) -> None:
        res = evaluate_snapshot_update_command(cmd)
        assert res["allowed"] is False
        assert res["runner"] == runner
        assert res["filter"] == expected_filter

    def test_phase4_delta_multiline_dollar_paren_comment_quote_balance(self) -> None:
        ml_blocked = "\n".join(
            [
                'OUT="$(',
                "  echo '\"' # ' ) unmatched quote inside comment",
                ')" && vitest -u -t after_multiline',
            ]
        )
        res = evaluate_snapshot_update_command(ml_blocked)
        assert res["allowed"] is False
        assert res["runner"] == "vitest"
        assert res["filter"] == "after_multiline"

        ml_safe = "\n".join(
            [
                'OUT="$(',
                "  echo '\"' # ' )",
                ')" && vitest -u src/clean.test.ts',
            ]
        )
        assert evaluate_snapshot_update_command(ml_safe)["allowed"] is True
        assert evaluate_snapshot_update_command("pytest --snapshot-update=0 -k foo")["allowed"] is True
        assert evaluate_snapshot_update_command("vitest --updateSnapshots=0 -t foo")["allowed"] is True


class TestInspectRecursiveDeleteSymlinks:
    def test_clean_tree_vs_direct_trailing_nested_broken_and_cycle_symlinks(self, tmp_path: Path) -> None:
        ext_secret = tmp_path / "external_secret"
        ext_secret.mkdir()
        (ext_secret / "keep.txt").write_text("protected", encoding="utf-8")

        clean_dir = tmp_path / "clean_dir"
        (clean_dir / "sub").mkdir(parents=True)
        (clean_dir / "sub" / "a.txt").write_text("ok", encoding="utf-8")

        clean_res = inspect_recursive_delete_symlinks("rm -rf clean_dir", cwd=str(tmp_path))
        assert clean_res["safe"] is True
        assert clean_res["code"] is None
        assert clean_res["targets_checked"] == [str(clean_dir)]
        assert clean_res["links_found"] == []
        assert clean_res["truncated_scan"] is False

        direct_sym = tmp_path / "sym_to_secret"
        os.symlink(ext_secret, direct_sym)

        direct_res = inspect_recursive_delete_symlinks("rm -rf sym_to_secret/", cwd=str(tmp_path))
        assert direct_res["safe"] is False
        assert direct_res["code"] == "RECURSIVE_DELETE_THROUGH_SYMLINK"
        assert direct_res["links_found"] == [str(direct_sym)]
        assert direct_res["reason"] and direct_res["corrective_prompt"]

        tree_links = tmp_path / "tree_with_links"
        (tree_links / "nested").mkdir(parents=True)
        nested_link = tree_links / "nested" / "ext_link"
        broken_link = tree_links / "nested" / "broken_link"
        cycle_link = tree_links / "nested" / "cycle_link"
        os.symlink(ext_secret, nested_link)
        os.symlink(tmp_path / "missing_target", broken_link)
        os.symlink(tree_links, cycle_link)

        nested_res = inspect_recursive_delete_symlinks([str(tree_links)], cwd=str(tmp_path))
        assert nested_res["safe"] is False
        assert nested_res["code"] == "RECURSIVE_DELETE_THROUGH_SYMLINK"
        assert sorted(nested_res["links_found"]) == sorted(
            [str(broken_link), str(cycle_link), str(nested_link)]
        )

    def test_git_worktree_powershell_globs_and_dynamic_vars(self, tmp_path: Path) -> None:
        ext_target = tmp_path / "ext"
        ext_target.mkdir()

        wt_dir = tmp_path / "repo" / "wt1"
        wt_dir.mkdir(parents=True)
        wt_link = wt_dir / "node_modules"
        os.symlink(ext_target, wt_link)

        git_res = inspect_recursive_delete_symlinks(
            "git -C repo worktree remove --force wt1",
            cwd=str(tmp_path),
        )
        assert git_res["safe"] is False
        assert git_res["targets_checked"] == [str(wt_dir)]
        assert git_res["links_found"] == [str(wt_link)]

        pwsh_res = inspect_recursive_delete_symlinks(
            "Remove-Item -Recurse -Force repo/wt1",
            cwd=str(tmp_path),
            shell="powershell",
        )
        assert pwsh_res["safe"] is False
        assert pwsh_res["links_found"] == [str(wt_link)]

        rd_res = inspect_recursive_delete_symlinks(
            "rd -r repo/wt1",
            cwd=str(tmp_path),
            shell="powershell",
        )
        assert rd_res["safe"] is False

        glob_parent = tmp_path / "glob_box"
        glob_parent.mkdir()
        g_link = glob_parent / "pkg-a"
        os.symlink(ext_target, g_link)

        glob_res = inspect_recursive_delete_symlinks(
            'rm -rf "$DYNAMIC_BUILD_DIR" `echo skip` glob_box/pkg-*',
            cwd=str(tmp_path),
        )
        assert glob_res["safe"] is False
        assert glob_res["links_found"] == [str(g_link)]

        safe_non_rec = inspect_recursive_delete_symlinks(
            'rm -f plain.txt && echo "rm -rf repo/wt1"',
            cwd=str(tmp_path),
        )
        assert safe_non_rec["safe"] is True
        assert safe_non_rec["targets_checked"] == []

    def test_bfs_priority_truncation_and_validation(self, tmp_path: Path) -> None:
        bfs_root = tmp_path / "bfs_root"
        (bfs_root / "a_deep" / "lvl2" / "lvl3").mkdir(parents=True)
        for i in range(10):
            (bfs_root / "a_deep" / "lvl2" / f"f{i}.txt").write_text("x", encoding="utf-8")
        z_shallow_link = bfs_root / "z_shallow_link"
        os.symlink(tmp_path, z_shallow_link)

        bfs_res = inspect_recursive_delete_symlinks([str(bfs_root)], cwd=str(tmp_path), max_entries=4)
        assert bfs_res["safe"] is False
        assert bfs_res["links_found"] == [str(z_shallow_link)]
        assert bfs_res["truncated_scan"] is True

        clean_deep = tmp_path / "clean_deep"
        (clean_deep / "d1" / "d2").mkdir(parents=True)
        (clean_deep / "d1" / "d2" / "leaf.txt").write_text("leaf", encoding="utf-8")
        depth_res = inspect_recursive_delete_symlinks([str(clean_deep)], cwd=str(tmp_path), max_depth=1)
        assert depth_res["safe"] is True
        assert depth_res["truncated_scan"] is True

        with pytest.raises(ValueError):
            inspect_recursive_delete_symlinks([], max_depth=-1)
        with pytest.raises(ValueError):
            inspect_recursive_delete_symlinks([], max_depth=True)  # type: ignore[arg-type]
        with pytest.raises(ValueError):
            inspect_recursive_delete_symlinks([], max_entries=0)
        with pytest.raises(ValueError):
            inspect_recursive_delete_symlinks([], max_entries=False)  # type: ignore[arg-type]

        assert inspect_recursive_delete_symlinks([], None)["safe"] is True
        with pytest.raises(TypeError):
            inspect_recursive_delete_symlinks([], [])  # type: ignore[arg-type]

        # WS1-O2: max_depth=0 scandir O(1) non-empty check
        empty_zero = tmp_path / "empty_zero"
        empty_zero.mkdir()
        empty_zero_res = inspect_recursive_delete_symlinks([empty_zero], cwd=tmp_path, max_depth=0)
        assert empty_zero_res["safe"] is True
        assert empty_zero_res["truncated_scan"] is False

        non_empty_zero_res = inspect_recursive_delete_symlinks([clean_deep], cwd=tmp_path, max_depth=0)
        assert non_empty_zero_res["safe"] is True
        assert non_empty_zero_res["truncated_scan"] is True

    def test_ws1_b1_b4_b5_ancestor_links_cd_find_pathlike_dollar_and_powershell(
        self, tmp_path: Path
    ) -> None:
        secret_dir = tmp_path / "secret"
        (secret_dir / "subdir").mkdir(parents=True)
        work_dir = tmp_path / "work"
        work_dir.mkdir()
        link_to_secret = work_dir / "link_to_secret"
        os.symlink(secret_dir, link_to_secret)

        # WS1-B1: command substitution inside double quotes
        echo_sub = inspect_recursive_delete_symlinks(
            'echo "$(rm -rf work/link_to_secret)"', cwd=tmp_path
        )
        assert echo_sub["safe"] is False
        assert echo_sub["links_found"] == [str(link_to_secret)]

        # WS1-B4 (1): ancestor symlink outside unrelated cwd
        outside_target = link_to_secret / "subdir"
        outside_res = inspect_recursive_delete_symlinks(
            f'rm -rf "{outside_target}"', cwd="/var/empty"
        )
        assert outside_res["safe"] is False
        assert outside_res["links_found"] == [str(link_to_secret)]

        # WS1-B4 (2): multi-segment cd, pushd, Set-Location/sl, and env -C / env --chdir
        assert (
            inspect_recursive_delete_symlinks("cd work && rm -rf link_to_secret", cwd=tmp_path)["safe"]
            is False
        )
        assert (
            inspect_recursive_delete_symlinks("pushd work; rm -rf link_to_secret", cwd=tmp_path)["safe"]
            is False
        )
        assert (
            inspect_recursive_delete_symlinks(
                "sl work; Remove-Item -Recurse link_to_secret", cwd=tmp_path, shell="powershell"
            )["safe"]
            is False
        )
        env_c_res = inspect_recursive_delete_symlinks(
            "env -C work rm -rf link_to_secret", cwd=tmp_path
        )
        assert env_c_res["safe"] is False
        assert env_c_res["links_found"] == [str(link_to_secret)]
        assert (
            inspect_recursive_delete_symlinks("env --chdir=work rm -rf link_to_secret", cwd=tmp_path)[
                "safe"
            ]
            is False
        )

        # WS1-B4 (3): find -delete and find -exec rm -rf
        find_del = inspect_recursive_delete_symlinks('find work -name "*" -delete', cwd=tmp_path)
        assert find_del["safe"] is False
        assert find_del["links_found"] == [str(link_to_secret)]

        find_dot = inspect_recursive_delete_symlinks("find -delete", cwd=work_dir)
        assert find_dot["safe"] is False
        assert find_dot["links_found"] == [str(link_to_secret)]

        find_exec = inspect_recursive_delete_symlinks(
            r"find work \( -type d -o -type l \) -exec rm -rf {} +", cwd=tmp_path
        )
        assert find_exec["safe"] is False
        assert find_exec["links_found"] == [str(link_to_secret)]

        find_non_rec = inspect_recursive_delete_symlinks(
            r'find work -name "*.tmp" -exec rm -f {} \;', cwd=tmp_path
        )
        assert find_non_rec["safe"] is True

        # WS1-B5: PathLike single arg, set[str], list[Path], TypeError on invalid types, literal $slug
        single_pathlike = inspect_recursive_delete_symlinks(link_to_secret, cwd=tmp_path)
        assert single_pathlike["safe"] is False
        assert single_pathlike["links_found"] == [str(link_to_secret)]

        set_paths = inspect_recursive_delete_symlinks({str(link_to_secret)}, cwd=tmp_path)
        assert set_paths["safe"] is False

        for bad_input in (b"rm -rf work", bytearray(b"x"), {"a": "b"}, 42, True, None):
            with pytest.raises(TypeError):
                inspect_recursive_delete_symlinks(bad_input)  # type: ignore[arg-type]

        routes_dir = tmp_path / "src" / "routes" / "$slug"
        routes_dir.mkdir(parents=True)
        slug_link = routes_dir / "sym"
        os.symlink(secret_dir, slug_link)

        assert inspect_recursive_delete_symlinks([routes_dir], cwd=tmp_path)["links_found"] == [
            str(slug_link)
        ]
        assert (
            inspect_recursive_delete_symlinks(r"rm -rf src/routes/\$slug", cwd=tmp_path)["links_found"]
            == [str(slug_link)]
        )
        assert (
            inspect_recursive_delete_symlinks("rm -rf 'src/routes/$slug'", cwd=tmp_path)["links_found"]
            == [str(slug_link)]
        )

        # WS1-B5: PowerShell `\` normalization, `/s/q` & `/q/s`, and `rm -Force` non-recursive
        rd_sq = inspect_recursive_delete_symlinks(
            r"rd /s/q work\link_to_secret", cwd=tmp_path, shell="powershell"
        )
        assert rd_sq["safe"] is False
        assert rd_sq["links_found"] == [str(link_to_secret)]

        rmdir_qs = inspect_recursive_delete_symlinks(r"rmdir /q/s work\link_to_secret", cwd=tmp_path)
        assert rmdir_qs["safe"] is False
        assert rmdir_qs["links_found"] == [str(link_to_secret)]

        pwsh_rm_force = inspect_recursive_delete_symlinks(
            r"rm -Force -Confirm:$false work\link_to_secret", cwd=tmp_path, shell="powershell"
        )
        assert pwsh_rm_force["safe"] is True
        assert pwsh_rm_force["targets_checked"] == []

    def test_phase4_delta_subshell_cwd_pushd_sudo_find_glob_parent_eacces_and_validation(
        self, tmp_path: Path
    ) -> None:
        secret_dir = tmp_path / "secret"
        (secret_dir / "subdir").mkdir(parents=True)
        empty_ext = tmp_path / "empty_ext"
        empty_ext.mkdir()

        work_dir = tmp_path / "work"
        work_dir.mkdir()
        link_to_secret = work_dir / "link_to_secret"
        os.symlink(secret_dir, link_to_secret)

        link_in_root = tmp_path / "link_in_root"
        os.symlink(empty_ext, link_in_root)

        # Item 1: Multiline $() with # comment + nested $() inside double quotes
        multiline_rm = "\n".join(
            [
                'OUT="$(',
                "  echo '\"' # ' )",
                ')" && rm -rf link_in_root',
            ]
        )
        assert inspect_recursive_delete_symlinks(multiline_rm, cwd=tmp_path)["safe"] is False
        assert (
            inspect_recursive_delete_symlinks(
                'echo "$(echo "$(rm -rf link_in_root)")"', cwd=tmp_path
            )["safe"]
            is False
        )

        # Item 2: Subshell (...) & $(...) cwd isolation + pushd . / bare pushd / Push-Location / Pop-Location
        subshell_cd = inspect_recursive_delete_symlinks(
            "(cd work && echo ok) && rm -rf link_in_root", cwd=tmp_path
        )
        assert subshell_cd["safe"] is False
        assert subshell_cd["links_found"] == [str(link_in_root)]

        subst_cd = inspect_recursive_delete_symlinks(
            'echo "$(cd work && echo ok)" && rm -rf link_in_root', cwd=tmp_path
        )
        assert subst_cd["safe"] is False
        assert subst_cd["links_found"] == [str(link_in_root)]

        pushd_dot = inspect_recursive_delete_symlinks(
            "pushd . && cd work && popd && rm -rf link_in_root", cwd=tmp_path
        )
        assert pushd_dot["safe"] is False
        assert pushd_dot["links_found"] == [str(link_in_root)]

        bare_pushd = inspect_recursive_delete_symlinks(
            "pushd work && pushd && rm -rf link_in_root", cwd=tmp_path
        )
        assert bare_pushd["safe"] is False
        assert bare_pushd["links_found"] == [str(link_in_root)]

        pwsh_push_pop = inspect_recursive_delete_symlinks(
            "Push-Location; Set-Location work; Pop-Location; Remove-Item -Recurse link_in_root",
            cwd=tmp_path,
            shell="powershell",
        )
        assert pwsh_push_pop["safe"] is False
        assert pwsh_push_pop["links_found"] == [str(link_in_root)]

        pwsh_push_arg_pop = inspect_recursive_delete_symlinks(
            "Push-Location work; Pop-Location; Remove-Item -Recurse link_in_root",
            cwd=tmp_path,
            shell="powershell",
        )
        assert pwsh_push_arg_pop["safe"] is False
        assert pwsh_push_arg_pop["links_found"] == [str(link_in_root)]

        # Item 3: sudo -D / --chdir + attached quoted/escaped $slug on env -C / git -C / sudo -D
        slug_wt = tmp_path / "src" / "routes" / "$slug" / "wt_sym"
        slug_wt.mkdir(parents=True)
        slug_link = slug_wt / "sym"
        os.symlink(secret_dir, slug_link)

        for cmd in (
            "sudo -D work rm -rf link_to_secret",
            "sudo -Dwork rm -rf link_to_secret",
            "sudo --user root --chdir work rm -rf link_to_secret",
            "sudo --user=root --chdir=work rm -rf link_to_secret",
            "env -C'src/routes/$slug' rm -rf wt_sym",
            r"env -Csrc/routes/\$slug rm -rf wt_sym",
            "git -C'src/routes/$slug' worktree remove --force wt_sym",
            r"git -Csrc/routes/\$slug worktree remove --force wt_sym",
            "sudo -D'src/routes/$slug' rm -rf wt_sym",
            "sudo --chdir='src/routes/$slug' rm -rf wt_sym",
        ):
            res = inspect_recursive_delete_symlinks(cmd, cwd=tmp_path)
            assert res["safe"] is False, f"Expected unsafe for: {cmd}"

        # Item 4: find -L / -H / -follow / trailing-slash symlink deref & glob parent symlink check
        for find_cmd in (
            "find -L work -type f -exec rm -f {} +",
            r"find work -follow -type f -exec unlink {} \;",
            "find -H work/link_to_secret -type f -exec rm -f {} +",
            "find work/link_to_secret/ -type f -exec rm -f {} +",
            "find work/link_to_secret/subdir -type f -exec rm -f {} +",
        ):
            res = inspect_recursive_delete_symlinks(find_cmd, cwd=tmp_path)
            assert res["safe"] is False, f"Expected unsafe for: {find_cmd}"

        glob_sym_parent = inspect_recursive_delete_symlinks("rm -rf link_in_root/*", cwd=tmp_path)
        assert glob_sym_parent["safe"] is False
        assert glob_sym_parent["links_found"] == [str(link_in_root)]

        glob_anc_sym = inspect_recursive_delete_symlinks(
            "rm -rf work/link_to_secret/subdir/*", cwd=tmp_path
        )
        assert glob_anc_sym["safe"] is False
        assert glob_anc_sym["links_found"] == [str(link_to_secret)]

        # Item 6: PermissionError (EACCES/EPERM) surfaces truncated_scan=True (both direct & glob parent)
        is_root = hasattr(os, "geteuid") and os.geteuid() == 0
        if not is_root:
            locked_dir = tmp_path / "locked_dir"
            (locked_dir / "inner").mkdir(parents=True)
            locked_dir.chmod(0o000)
            try:
                direct_locked = inspect_recursive_delete_symlinks([locked_dir], cwd=tmp_path)
                assert direct_locked["safe"] is True
                assert direct_locked["truncated_scan"] is True

                glob_locked = inspect_recursive_delete_symlinks("rm -rf locked_dir/*", cwd=tmp_path)
                assert glob_locked["safe"] is True
                assert glob_locked["truncated_scan"] is True

                zero_locked = inspect_recursive_delete_symlinks(
                    [locked_dir], cwd=tmp_path, max_depth=0
                )
                assert zero_locked["safe"] is True
                assert zero_locked["truncated_scan"] is True
            finally:
                locked_dir.chmod(0o755)

        # Item 7: 1:1 TypeError validation parity with JS
        for bad_elem in ([42], {42}):
            with pytest.raises(TypeError):
                inspect_recursive_delete_symlinks(bad_elem)  # type: ignore[arg-type]
        with pytest.raises(TypeError):
            inspect_recursive_delete_symlinks([], cwd=123)  # type: ignore[arg-type]
        with pytest.raises(TypeError):
            inspect_recursive_delete_symlinks([], cwd=True)  # type: ignore[arg-type]
        with pytest.raises(TypeError):
            inspect_recursive_delete_symlinks([], shell=123)
        with pytest.raises(TypeError):
            inspect_recursive_delete_symlinks([], shell=False)


class TestDeterministicStepMeter:
    def test_defaults_and_pre_allocation_latching(self) -> None:
        defaults = create_deterministic_step_meter()
        assert isinstance(defaults, DeterministicStepMeter)
        assert defaults.snapshot() == {
            "ok": True,
            "steps_used": 0,
            "step_limit": 1_000_000,
            "output_used": 0,
            "output_limit": 100_000,
            "coordinate_limit": 33_554_432,
            "diagnostics": [],
        }

        meter = create_deterministic_step_meter(step_limit=5, output_limit=3, coordinate_limit=100)
        assert meter.charge_steps(3, "parse") == {
            "ok": True,
            "diagnostic": None,
            "remaining_steps": 2,
        }
        assert meter.charge_steps(2, "bind") == {
            "ok": True,
            "diagnostic": None,
            "remaining_steps": 0,
        }

        step_fail = meter.charge_steps(2, "expand_macro")
        assert step_fail["ok"] is False
        assert step_fail["diagnostic"]["code"] == "E_STEP_LIMIT"
        assert step_fail["diagnostic"]["limit"] == 5
        assert step_fail["diagnostic"]["attempted"] == 7
        assert step_fail["diagnostic"]["context"] == "expand_macro"

        after_latch = meter.charge_steps(0, "after_latch")
        assert after_latch["ok"] is False
        assert after_latch["diagnostic"]["context"] == "expand_macro"

        assert meter.charge_output(2, "wall_svg") == {
            "ok": True,
            "diagnostic": None,
            "remaining_output": 1,
        }
        out_fail = meter.charge_output(2, "grid_svg")
        assert out_fail["ok"] is False
        assert out_fail["diagnostic"]["code"] == "E_DRAWING_LIMIT"
        assert out_fail["diagnostic"]["limit"] == 3
        assert out_fail["diagnostic"]["attempted"] == 4
        assert out_fail["diagnostic"]["context"] == "grid_svg"

        snap = meter.snapshot()
        assert snap["ok"] is False
        assert snap["steps_used"] == 5
        assert snap["output_used"] == 2
        assert len(snap["diagnostics"]) == 2

    def test_coordinate_bounds_and_validation(self) -> None:
        meter = create_deterministic_step_meter(coordinate_limit=1024)
        assert meter.check_coordinate(0) == {"ok": True, "diagnostic": None}
        assert meter.check_coordinate(-1024) == {"ok": True, "diagnostic": None}
        assert meter.check_coordinate(1024) == {"ok": True, "diagnostic": None}

        for bad_coord in (1024.5, -2000, math.nan, math.inf, True, False, "50"):
            res = meter.check_coordinate(bad_coord, "vertex.x")
            assert res["ok"] is False
            assert res["diagnostic"]["code"] == "E_OUT_OF_RANGE"
            assert res["diagnostic"]["limit"] == 1024
            assert res["diagnostic"]["context"] == "vertex.x"

        assert meter.snapshot()["ok"] is False

        snap = meter.snapshot()
        snap["diagnostics"].clear()
        assert len(meter.snapshot()["diagnostics"]) > 0

        with pytest.raises(ValueError):
            meter.charge_steps(-1)
        with pytest.raises(ValueError):
            meter.charge_steps(math.nan)
        with pytest.raises(ValueError):
            meter.charge_steps(True)
        with pytest.raises(ValueError):
            meter.charge_output(-0.1)
        with pytest.raises(ValueError):
            meter.charge_output(False)

        with pytest.raises(ValueError):
            create_deterministic_step_meter(step_limit=0)
        with pytest.raises(ValueError):
            create_deterministic_step_meter(step_limit=1.5)  # type: ignore[arg-type]
        with pytest.raises(ValueError):
            create_deterministic_step_meter(step_limit=True)  # type: ignore[arg-type]
        with pytest.raises(ValueError):
            create_deterministic_step_meter(step_limit=(1 << 53))
        with pytest.raises(ValueError):
            create_deterministic_step_meter(output_limit=-5)
        with pytest.raises(ValueError):
            create_deterministic_step_meter(output_limit=(1 << 53))
        with pytest.raises(ValueError):
            create_deterministic_step_meter(coordinate_limit=math.nan)
        with pytest.raises(ValueError):
            create_deterministic_step_meter(coordinate_limit=False)

        assert create_deterministic_step_meter(None).snapshot()["step_limit"] == 1_000_000
        with pytest.raises(TypeError):
            create_deterministic_step_meter([])  # type: ignore[arg-type]

    def test_ws1_o1_sub_ulp_float_absorption_and_max_safe_integer_cap(self) -> None:
        m1 = create_deterministic_step_meter(step_limit=10, output_limit=10)
        assert m1.charge_steps(10)["ok"] is True
        post_step = m1.charge_steps(1e-16, "tiny_step")
        assert post_step["ok"] is False
        assert post_step["diagnostic"]["code"] == "E_STEP_LIMIT"

        assert m1.charge_output(10)["ok"] is True
        post_out = m1.charge_output(1e-16, "tiny_out")
        assert post_out["ok"] is False
        assert post_out["diagnostic"]["code"] == "E_DRAWING_LIMIT"

        big_lim = (1 << 53) - 2
        m_big = create_deterministic_step_meter(step_limit=big_lim)
        assert m_big.charge_steps(big_lim)["ok"] is True
        assert m_big.charge_steps(0.5, "half_step")["ok"] is False

        m_sub = create_deterministic_step_meter(step_limit=20)
        assert m_sub.charge_steps(10)["ok"] is True
        before = m_sub.snapshot()["steps_used"]
        assert m_sub.charge_steps(1e-16)["ok"] is True
        assert m_sub.snapshot()["steps_used"] > before

        # Phase-4 Delta (Item 5): Exact IEEE-754 Knuth 2Sum pre-allocation budget checks
        max_safe = (1 << 53) - 1
        m_max_safe = create_deterministic_step_meter(step_limit=max_safe, output_limit=max_safe)
        assert m_max_safe.charge_steps(1.5)["ok"] is True
        max_safe_step_breach = m_max_safe.charge_steps(9_007_199_254_740_990, "knuth_max_safe")
        assert max_safe_step_breach["ok"] is False
        assert max_safe_step_breach["diagnostic"]["code"] == "E_STEP_LIMIT"

        assert m_max_safe.charge_output(1.5)["ok"] is True
        max_safe_out_breach = m_max_safe.charge_output(9_007_199_254_740_990, "knuth_max_safe_out")
        assert max_safe_out_breach["ok"] is False
        assert max_safe_out_breach["diagnostic"]["code"] == "E_DRAWING_LIMIT"

        m_even_big = create_deterministic_step_meter(step_limit=9_007_199_254_740_990)
        assert m_even_big.charge_steps(0.5)["ok"] is True
        assert m_even_big.charge_steps(9_007_199_254_740_990)["ok"] is False

        m_tiny_first = create_deterministic_step_meter(step_limit=10, output_limit=10)
        assert m_tiny_first.charge_steps(1e-16)["ok"] is True
        tiny_step_breach = m_tiny_first.charge_steps(10, "full_after_tiny")
        assert tiny_step_breach["ok"] is False
        assert tiny_step_breach["diagnostic"]["code"] == "E_STEP_LIMIT"

        assert m_tiny_first.charge_output(1e-16)["ok"] is True
        tiny_out_breach = m_tiny_first.charge_output(10, "full_out_after_tiny")
        assert tiny_out_breach["ok"] is False
        assert tiny_out_breach["diagnostic"]["code"] == "E_DRAWING_LIMIT"

        m_mid_ulp = create_deterministic_step_meter(step_limit=10)
        assert m_mid_ulp.charge_steps(5)["ok"] is True
        assert m_mid_ulp.charge_steps(1e-30)["ok"] is True
        assert m_mid_ulp.charge_steps(5)["ok"] is False
