"""Render each worker topology with dummy credentials. Requires Docker Compose v2."""

import json
import os
from pathlib import Path
import re
import subprocess
import unittest
from tempfile import TemporaryDirectory


INFRA = Path(__file__).resolve().parents[2]
STACKS = (
    ("compose/docker-compose", "compose/docker-compose.workers"),
    ("dokploy/compose", "dokploy/compose.workers"),
    ("dokploy/compose.instabox", "dokploy/compose.instabox.workers"),
    ("dokploy/compose.runtime", "dokploy/compose.instabox.workers"),
)


def render(base, overlay, **settings):
    files = [INFRA / (name + ".yml") for name in (base, overlay)]
    env = {key: os.environ[key] for key in ("PATH", "HOME", "DOCKER_CONFIG") if key in os.environ}
    for path in files:
        for variable in re.findall(r"\$\{([A-Z0-9_]+):?\?", path.read_text()):
            env[variable] = "dummy"
    env.update(CREWAID_BULL_PREFIX="test-jobs", CREWAID_REDIS_BUS_PREFIX="test-bus",
               CREWAID_CREDENTIAL_KEY_ACTIVE="1", CREWAID_OPENROUTER_API_KEY="fixture")
    env.update(settings)

    def config(*paths):
        flags = [flag for path in paths for flag in ("-f", path)]
        result = subprocess.check_output(
            ["docker", "compose", "--env-file", os.devnull, *flags,
             "config", "--no-env-resolution", "--format", "json"],
            env=env,
        )
        return json.loads(result)["services"]

    # An include may read a sibling .env even when the CLI uses --env-file.
    # Copy only Compose files so the test never sees deployment credentials.
    with TemporaryDirectory() as directory:
        def copy(path):
            target = Path(directory) / path.name
            target.write_text(path.read_text())
            return target

        services = config(*map(copy, files))
        if base.startswith("dokploy/"):
            single_path = INFRA / (base + ".split.yml")
            if config(copy(single_path)) != services:
                raise AssertionError(f"{single_path} differs from the two-file deployment")
        return services


class WorkerOverlays(unittest.TestCase):
    def test_dokploy_split_paths_declare_the_routed_service_themselves(self):
        # Dokploy parses the Compose path with a plain YAML reader to attach the
        # domain's Traefik labels before it runs Compose, and it never follows
        # `include`. A split path that only includes the base fails every deploy
        # with "attached to service orchestrator which does not exist".
        for base, _ in STACKS:
            if not base.startswith("dokploy/"):
                continue
            path = INFRA / (base + ".split.yml")
            with self.subTest(path=path.name):
                text = path.read_text()
                self.assertIsNone(re.search(r"^include:", text, re.M))
                self.assertRegex(text, r"(?ms)^services:\n.*?^  orchestrator:\n")

    def test_self_hosted_server_preserves_explicit_opt_outs_and_quota_limits(self):
        options = dict(
            ROUTINE_WORKER="false", BOT_MESSAGE_WORKER="false",
            PROACTIVE_SWEEP_INTERVAL_MS="0", ARTIFACT_REAP_INTERVAL_MS="0",
            ARTIFACT_REAP_ON_BOOT="false", ARTIFACT_MIN_FREE_MB="0",
            ARTIFACT_MAX_USER_MB="123", ARTIFACT_MAX_TOTAL_MB="456",
        )
        services = render(*STACKS[0], **options)
        for key, value in options.items():
            self.assertEqual(services["orchestrator"]["environment"].get(key), value, key)
            self.assertNotIn(key, services["worker-ops"]["environment"])

    def test_cutover_and_each_rollback(self):
        for base, overlay in STACKS:
            for groups in ("", "artifacts,work", "artifacts", "work"):
                with self.subTest(stack=base, groups=groups):
                    settings = {}
                    if groups:
                        settings.update(CREWAID_DISABLED_WORKER_GROUPS="skills," + groups,
                                        OPS_WORKER_GROUPS=groups, OPS_WORKER_REPLICAS="2")
                    services = render(base, overlay, **settings)
                    api = services["orchestrator"]
                    self.assertEqual(services["worker-skills"]["scale"], 1)
                    self.assertEqual(services["worker-ops"]["scale"], 2 if groups else 0)
                    active = []
                    for pool in ("worker-skills", "worker-ops"):
                        worker = services[pool]
                        self.check_worker(worker, api)
                        if worker["scale"]:
                            active.extend(worker["environment"]["CREWAID_WORKER_GROUPS"].split(","))
                    self.assertCountEqual(
                        active, api["environment"]["CREWAID_DISABLED_WORKER_GROUPS"].split(",")
                    )
                    ops = services["worker-ops"]
                    self.assertIn(ops["stop_grace_period"], ("2m15s", "135s"))
                    self.assertEqual(ops["environment"]["WORKER_SHUTDOWN_TIMEOUT_MS"], "120000")
                    self.assertNotIn("CREWAID_OPENROUTER_API_KEY", ops["environment"])

    def check_worker(self, worker, api):
        self.assertEqual(worker["image"], api["image"])
        self.assertFalse(any(worker.get(key) for key in ("ports", "expose", "env_file", "container_name")))
        self.assertNotIn("docker.sock", str(worker))
        self.assertIn("apps/orchestrator/dist/worker-health.js", worker["healthcheck"]["test"])
        env = worker["environment"]
        self.assertEqual(env["CREWAID_PROCESS_ROLE"], "worker")
        self.assertEqual(env["DATABASE_POOL_MAX"], "5")
        for key in env:
            self.assertFalse(key.startswith(("STRIPE_", "SANDBOX_", "BETTER_AUTH_", "MIGRATION_",
                                             "INSTABOX_", "RUNTIME_")), key)
        for key in ("CREWAID_EDITION", "DATABASE_URL", "REDIS_URL", "CREWAID_CREDENTIAL_KEYRING",
                    "CREWAID_CREDENTIAL_KEY_ACTIVE", "CREWAID_BULL_PREFIX", "CREWAID_REDIS_BUS_PREFIX",
                    "ARTIFACT_R2_ACCOUNT_ID", "ARTIFACT_R2_BUCKET", "ARTIFACT_R2_ACCESS_KEY_ID",
                    "ARTIFACT_R2_SECRET_ACCESS_KEY"):
            self.assertEqual(env[key], api["environment"][key], key)
        if not env["ARTIFACT_R2_BUCKET"]:
            self.assertEqual(worker["volumes"], api["volumes"])
            self.assertEqual(env["ARTIFACT_SHARED_FS"], "true")


if __name__ == "__main__":
    unittest.main()
