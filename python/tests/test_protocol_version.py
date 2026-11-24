"""协议客户端自称与包版本解耦（ADR-0001）。"""

from pathlib import Path

from wechatbot.protocol import (
    CHANNEL_VERSION,
    DEFAULT_BOT_AGENT,
    ILINK_APP_CLIENT_VERSION,
)


def test_client_version_is_the_independent_constant():
    assert CHANNEL_VERSION == "0.1.0"
    assert DEFAULT_BOT_AGENT.startswith("WeChatBot/")
    assert DEFAULT_BOT_AGENT.endswith(CHANNEL_VERSION)


def test_client_version_header_encodes_the_constant():
    # 0.1.0 → 0x00 01 00 = 256
    assert ILINK_APP_CLIENT_VERSION == "256"


def test_protocol_module_does_not_read_package_metadata():
    """防止回退到「读包元数据当自称」的实现。"""
    source = Path(__file__).resolve().parents[1] / "wechatbot" / "protocol.py"
    text = source.read_text(encoding="utf-8")
    assert "pkg_version(" not in text
    assert "importlib.metadata" not in text.split('"""', 2)[-1]
