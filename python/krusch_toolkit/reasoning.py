"""
Pre-Reasoning engine integration wrapper.
Provides low-latency, deterministic System 2 reasoning traces.
"""

from typing import Optional, Dict, Any, Tuple
import logging
import os

logger = logging.getLogger(__name__)

# Lazy imports to prevent importing torch at module level
_engine_cache: Dict[Tuple[Optional[str], str], Any] = {}


def _resolve_checkpoint_path(checkpoint_path: Optional[str]) -> Optional[str]:
    if checkpoint_path is None:
        return None
    raw_ckpt = str(checkpoint_path).strip()
    if not raw_ckpt:
        return None
    return os.path.realpath(os.path.abspath(os.path.expanduser(raw_ckpt)))


def _normalize_engine_key(checkpoint_path: Optional[str], device: str) -> Tuple[Optional[str], str]:
    norm_ckpt = _resolve_checkpoint_path(checkpoint_path)
    norm_device = str(device or "auto").strip().lower() or "auto"
    return (norm_ckpt, norm_device)


def get_engine(checkpoint_path: Optional[str] = None, device: str = "auto"):
    """
    Lazy initializer for the Pre-Reasoning ReasoningEngine.
    """
    resolved_ckpt = _resolve_checkpoint_path(checkpoint_path)
    key = _normalize_engine_key(resolved_ckpt, device)
    if key in _engine_cache:
        return _engine_cache[key]

    try:
        from pre_reasoning import get_engine as load_pre_reasoning
    except ImportError as e:
        logger.error("pre-reasoning is not installed. Run 'pip install -e projects/pre-reasoning'")
        raise RuntimeError("pre-reasoning package not found in current environment") from e

    try:
        engine = load_pre_reasoning(checkpoint_path=resolved_ckpt, device=device)
        _engine_cache[key] = engine
        return engine
    except Exception as e:
        logger.error(f"Failed to initialize pre-reasoning engine: {e}")
        raise e

def analyze(text: str, checkpoint_path: Optional[str] = None, device: str = "auto") -> Dict[str, Any]:
    """
    Analyze natural language problem text and return a structural trace.
    """
    engine = get_engine(checkpoint_path=checkpoint_path, device=device)
    return engine.analyze(text)

def pulse(original_problem: str, response: str, checkpoint_path: Optional[str] = None, device: str = "auto") -> Dict[str, Any]:
    """
    Pulse check a draft response against detected root blockers from the problem.
    """
    engine = get_engine(checkpoint_path=checkpoint_path, device=device)
    return engine.pulse(original_problem, response)
