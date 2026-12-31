"""
Flask auth helpers — extracted from Pocket Lawyer's production auth patterns.

Provides factory functions for Flask-Login setup, subscription-tier gating,
rate limiting with graceful fallback, and password hashing.

Usage:
    from krusch_toolkit.auth import create_flask_auth, require_subscription, hash_password

    # In app setup:
    create_flask_auth(app, user_loader_fn)

    # In routes:
    @app.route('/api/premium')
    @login_required
    @require_subscription('professional')
    def premium_endpoint():
        ...
"""

import functools
import logging
from typing import Callable

import bcrypt

logger = logging.getLogger(__name__)


def create_flask_auth(app, user_loader: Callable, *, login_view: str = 'auth.login'):
    """
    Configure Flask-Login on a Flask app.

    Args:
        app: Flask application instance
        user_loader: Function that loads a user by ID — receives user_id, returns user or None
        login_view: Route name for the login page (default 'auth.login')

    Returns:
        LoginManager instance
    """
    from flask_login import LoginManager

    login_manager = LoginManager()
    login_manager.init_app(app)
    login_manager.login_view = login_view
    login_manager.login_message_category = 'info'

    @login_manager.user_loader
    def load_user(user_id):
        return user_loader(user_id)

    logger.info(f"Flask-Login initialized (login_view={login_view})")
    return login_manager


_SUBSCRIPTION_TIER_RANKS = {
    'free': 0,
    'trial': 1,
    'basic': 2,
    'pro': 3,
    'professional': 3,
    'premium': 4,
    'firm': 5,
    'enterprise': 6,
}


def require_subscription(tier: str):
    """
    Decorator to require a minimum subscription tier.

    Enforces a fail-closed tier hierarchy:
    ``free < trial < basic < pro/professional < premium < firm < enterprise``.
    Unknown or lower tiers receive HTTP 403.

    Usage:
        @require_subscription('professional')
        def premium_feature():
            ...

    Args:
        tier: Required subscription tier string

    Returns:
        Decorator function
    """
    from flask import jsonify, url_for
    from flask_login import current_user, login_required

    required_tier = tier.strip().lower() if isinstance(tier, str) else ''
    required_rank = _SUBSCRIPTION_TIER_RANKS.get(required_tier)

    def decorator(f):
        @functools.wraps(f)
        @login_required
        def decorated(*args, **kwargs):
            raw_user_tier = getattr(current_user, 'subscription_tier', 'free')
            user_tier = raw_user_tier.strip().lower() if isinstance(raw_user_tier, str) else ''
            user_rank = _SUBSCRIPTION_TIER_RANKS.get(user_tier)

            if required_rank is None or user_rank is None or user_rank < required_rank:
                return jsonify({
                    'error': f'This feature requires a {required_tier or "valid"} subscription',
                    'upgrade_url': url_for('auth.subscription', _external=True) if _has_route('auth.subscription') else '/upgrade',
                }), 403

            return f(*args, **kwargs)
        return decorated
    return decorator


def _resolve_flask_limiter(ext):
    """Resolve a Limiter instance from Flask extensions (supports direct object or set/sequence in Flask-Limiter 3+)."""
    if ext is None:
        return None
    if callable(getattr(ext, 'limit', None)):
        return ext
    if isinstance(ext, (set, frozenset, list, tuple)):
        for candidate in ext:
            if callable(getattr(candidate, 'limit', None)):
                return candidate
    return None


def safe_rate_limit(limit_string: str, limiter=None):
    """
    Graceful rate limiting decorator — falls through if flask-limiter unavailable.

    Usage:
        @safe_rate_limit("10 per minute")
        def my_endpoint():
            ...

        @safe_rate_limit("10 per minute", limiter=limiter)
        def explicit_endpoint():
            ...

    Args:
        limit_string: Rate limit string (e.g., "10 per minute", "3 per hour")
        limiter: Optional explicit Flask-Limiter instance

    Returns:
        Decorator function
    """
    def decorator(f):
        try:
            target = _resolve_flask_limiter(limiter)
            if target is None:
                from flask import current_app
                target = _resolve_flask_limiter(current_app.extensions.get('limiter'))
            if target is not None:
                return target.limit(limit_string)(f)
        except (RuntimeError, ImportError):
            pass
        return f
    return decorator


# ── Password Hashing ────────────────────────────────────────────────────────

def hash_password(password: str) -> str:
    """
    Hash a password using bcrypt.

    Args:
        password: Plain text password

    Returns:
        Bcrypt hash string
    """
    return bcrypt.hashpw(password.encode('utf-8'), bcrypt.gensalt()).decode('utf-8')


def verify_password(password: str, hashed: str) -> bool:
    """
    Verify a password against a bcrypt hash.

    Args:
        password: Plain text password
        hashed: Bcrypt hash to check against

    Returns:
        True if password matches
    """
    return bcrypt.checkpw(password.encode('utf-8'), hashed.encode('utf-8'))


# ── Internal Helpers ─────────────────────────────────────────────────────────

def _has_route(endpoint: str) -> bool:
    """Check if a Flask route endpoint exists."""
    try:
        from flask import current_app
        return endpoint in current_app.view_functions
    except (RuntimeError, ImportError):
        return False
