"""Run Onnie on Terminal-Bench and other Harbor datasets.

    npm pack                                   # in the onnie folder, makes onnie-0.1.0.tgz
    export ONNIE_TARBALL=$PWD/onnie-0.1.0.tgz
    PYTHONPATH=integrations/harbor harbor run -d terminal-bench/terminal-bench-2-1 \
        -a onnie_agent:Onnie -m openrouter/z-ai/glm-5.3

Several models separated by "+" hand over to each other when one fails:
    -m openrouter/cheap/model+anthropic/claude-opus-5-6
"""
import json
import os
import shlex
from pathlib import Path
from typing import override

from harbor.agents.installed.base import BaseInstalledAgent, with_prompt_template
from harbor.agents.installed.node_install import nvm_node_install_snippet
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext

KEYS = ("ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY", "OPENCODE_API_KEY", "GEMINI_API_KEY", "VENICE_API_KEY",
        "CHUTES_API_KEY", "GROQ_API_KEY", "CEREBRAS_API_KEY", "DEEPSEEK_API_KEY", "MISTRAL_API_KEY", "XAI_API_KEY", "TOGETHER_API_KEY")
NVM = 'export NVM_DIR="$HOME/.nvm"; . "$NVM_DIR/nvm.sh" 2>/dev/null || true; '
RESULT = "onnie.json"


class Onnie(BaseInstalledAgent):
    @staticmethod
    @override
    def name() -> str:
        return "onnie"

    @override
    def get_version_command(self) -> str | None:
        return NVM + "onnie --version"

    @override
    async def install(self, environment: BaseEnvironment) -> None:
        tarball = os.environ.get("ONNIE_TARBALL")
        if not tarball or not Path(tarball).is_file():
            raise ValueError("Set ONNIE_TARBALL to the file made by `npm pack`.")
        await self.ensure_system_dependencies(environment, ("curl", "git"))
        await environment.upload_file(tarball, "/tmp/onnie.tgz")
        await self.exec_as_agent(environment, command="set -e; " + nvm_node_install_snippet() + " && npm install -g /tmp/onnie.tgz && onnie --version")

    @override
    @with_prompt_template
    async def run(self, instruction: str, environment: BaseEnvironment, context: AgentContext) -> None:
        if not self.model_name:
            raise ValueError("Pass a model with -m provider/model.")
        models = " ".join(f"-m {shlex.quote(m)}" for m in self.model_name.split("+"))
        env = {k: os.environ[k] for k in KEYS if os.environ.get(k)}
        # --yolo is safe here: the task container is disposable.
        await self.exec_as_agent(
            environment,
            command=NVM + f"onnie --yolo --json {models} -- {shlex.quote(instruction)} > /logs/agent/{RESULT} 2> /logs/agent/onnie.log || test -s /logs/agent/{RESULT}",
            env=env,
        )

    @override
    def populate_context_post_run(self, context: AgentContext) -> None:
        try:
            result = json.loads((self.logs_dir / RESULT).read_text().strip().splitlines()[-1])
        except (OSError, ValueError, IndexError):
            return
        usage = result.get("usage", {})
        context.n_input_tokens = usage.get("input", 0)
        context.n_cache_tokens = usage.get("cached", 0)
        context.n_output_tokens = usage.get("output", 0)
        context.cost_usd = usage.get("cost") or None
        context.metadata = {"status": result.get("status"), "target": result.get("target")}
