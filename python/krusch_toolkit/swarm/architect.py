"""
The Architectural Generative Engine powered by OpenAI Agents pattern.
Combines Contextual Constraints with the Goal to build the final BlueprintState.
Evaluates the State via PSDD Spectral Math before returning.
"""
import hashlib
import inspect
import json
import logging
import os
import re
from typing import Any, Optional, List
from pydantic import ValidationError

from openai import AsyncOpenAI

from krusch_toolkit.config import load_project_config
from .blueprint_schema import BlueprintState, ContextualConstraint
from .psdd import psdd_engine
from .db_bridge import db_bridge

logger = logging.getLogger(__name__)


def _normalize_openai_base_url(raw_url: str) -> str:
    clean = str(raw_url or "").strip().rstrip("/")
    if clean.endswith("/chat/completions"):
        clean = clean[: -len("/chat/completions")].rstrip("/")
    return clean or "http://127.0.0.1:11434/v1"


def _append_retry_feedback(messages: list, message: Any, feedback: str) -> None:
    tool_calls = getattr(message, "tool_calls", None) or []
    if tool_calls:
        for tc in tool_calls:
            tc_id = getattr(tc, "id", None)
            if tc_id is None and isinstance(tc, dict):
                tc_id = tc.get("id")
            if tc_id is not None:
                messages.append({
                    "role": "tool",
                    "tool_call_id": tc_id,
                    "content": feedback,
                })
    else:
        messages.append({
            "role": "user",
            "content": feedback,
        })


async def draft_architecture(
    goal: str,
    constraints: List[ContextualConstraint],
    config: dict,
    max_retries: int = 5,
    commit: bool = False,
) -> Optional[BlueprintState]:
    """
    Stateful Agent orchestrator that loops until the PSDD math constraint passes.
    """
    logger.info(f"[Architect] Instantiating Agent for: {goal}")
    
    constraint_text = "\n".join([f"- [{c.source_persona}]: {c.rule}" for c in constraints])
    
    system_prompt = (
         "You are the Principal Systems Architect. "
         "Your job is to read the user target and generate a BlueprintState.\n"
         "You have access to a tool named `evaluate_and_commit_blueprint`. "
         "You MUST use this tool to submit your design. If the tool returns a PSDD error, "
         "you must self-correct your graph to reduce entropy and try again.\n\n"
         f"MANDATORY CONSTRAINTS:\n{constraint_text}"
    )

    messages = [
        {"role": "system", "content": system_prompt},
        {"role": "user", "content": f"[GOAL]: {goal}"}
    ]

    # Route to OpenAI-compatible inference endpoint (local Ollama by default)
    raw_base_url = (
        config.get("agent_base_url")
        or config.get("api_url")
        or os.environ.get("OLLAMA_OPENAI_URL", "http://127.0.0.1:11434/v1")
    )
    base_url = _normalize_openai_base_url(raw_base_url)
    api_key = (
        config.get("agent_api_key")
        or config.get("api_key")
        or os.environ.get("AGENT_API_KEY", "ollama")
    )
    model_name = config.get("model", "qwen3-coder-30b-moe:latest")
    
    logger.info(f"[Architect] Initializing OpenAI Client via VRAM Pool: {base_url} ({model_name})")
    
    client = AsyncOpenAI(base_url=base_url, api_key=api_key)

    tools = [
        {
            "type": "function",
            "function": {
                "name": "evaluate_and_commit_blueprint",
                "description": "Submits a full SMLMG Blueprint for PSDD spectral check and database commitment.",
                "parameters": BlueprintState.model_json_schema()
            }
        }
    ]

    try:
        for attempt in range(max_retries):
            try:
                logger.info(f"[Architect] Executing Agent turn (Loop {attempt + 1}/{max_retries})")
                
                response = await client.chat.completions.create(
                    model=model_name,
                    messages=messages,
                    tools=tools,
                    tool_choice={"type": "function", "function": {"name": "evaluate_and_commit_blueprint"}},
                    temperature=0.1
                )

                message = response.choices[0].message
                messages.append(message)

                args = None
                if message.tool_calls:
                    try:
                        args = json.loads(message.tool_calls[0].function.arguments)
                    except Exception as e:
                        logger.warning(f"Error parsing tool calls argument json: {e}")
                elif message.content:
                    try:
                        json_str = message.content
                        match = re.search(r'```(?:json)?\s*(.*?)\s*```', message.content, re.DOTALL)
                        if match:
                            json_str = match.group(1)

                        parsed = json.loads(json_str)
                        if isinstance(parsed, dict):
                            if "arguments" in parsed:
                                args = parsed["arguments"]
                                if isinstance(args, str):
                                    args = json.loads(args)
                            elif "phase_graph" in parsed:
                                args = parsed
                    except Exception as e:
                        logger.warning(f"[Architect] Attempted to parse raw text as tool call but failed: {e}")

                if isinstance(args, dict) and args:
                    try:
                        # Re-inject constraints since they are globally mandated upstream
                        args['global_constraints'] = [c.model_dump() for c in constraints]
                        blueprint = BlueprintState(**args)
                    except ValidationError as ve:
                        logger.warning(f"[Architect] Schema Error: {ve}")
                        _append_retry_feedback(
                            messages,
                            message,
                            f"Schema Validation Error: {str(ve)}. Ensure your JSON matches exactly.",
                        )
                        continue

                    # Evaluate the syntactical bounds via PSDD spectral math
                    eval_result = psdd_engine.evaluate_blueprint(blueprint)
                    
                    if eval_result['status'] == 'SAFE':
                        logger.info("[Architect] Mathematical Trajectory verified SAFE.")
                        if commit:
                            task_id_hash = hashlib.sha256(goal.encode("utf-8")).hexdigest()[:8]
                            blueprint_json = blueprint.model_dump_json()
                            committed = db_bridge.commit_blueprint(f"task_{task_id_hash}", blueprint_json)
                            if not committed:
                                logger.error(f"[Architect] Failed to commit verified blueprint task_{task_id_hash}.")
                                return None

                        return blueprint
                    else:
                        error_msg = f"PSDD Spectral Limits Exceeded: {eval_result['total_entropy']}. Flatten the phase graph and reduce inter-file dependencies!"
                        logger.warning("[Architect] PSDD TRIPPED! Requesting Agent correction.")
                        _append_retry_feedback(messages, message, error_msg)
                else:
                    # If the model breaks constraints and responds with text or invalid tool JSON, request a valid tool call
                    logger.warning(f"[Architect] Model responded with invalid/raw text instead of valid tool call: {message.content}")
                    _append_retry_feedback(
                        messages,
                        message,
                        "You MUST submit your response using the `evaluate_and_commit_blueprint` tool with valid JSON arguments. Do not converse.",
                    )

            except Exception as e:
                logger.error(f"[Architect] Agent execution error: {str(e)}")
                break
    finally:
        close_fn = getattr(client, "close", None)
        if callable(close_fn):
            maybe_coro = close_fn()
            if inspect.isawaitable(maybe_coro):
                await maybe_coro

    logger.critical("[Architect] Failed to converge on a stable graph after Max Retries.")
    return None
