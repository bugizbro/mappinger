import pytest

from mappinger.render import TargetError, locate


def make(tmp_path, *names):
    (tmp_path / "config").mkdir()
    for name in names:
        (tmp_path / "config" / name).write_text("")
    return tmp_path


def test_locate_finds_the_keymap_and_its_layout(tmp_path):
    target = locate(make(tmp_path, "kb.keymap", "kb.json", "west.yml"))
    assert (target.name, target.shown_path) == ("kb", "config/kb.keymap")
    assert target.layout.name == "kb.json"
    assert target.config == tmp_path.resolve() / "keymap_drawer.config.yaml"


def test_locate_with_explicit_keymap(tmp_path):
    root = make(tmp_path, "a.keymap", "a.json", "b.keymap", "b.json")
    assert locate(root, root / "config" / "b.keymap").name == "b"


@pytest.mark.parametrize("names", [(), ("kb.keymap",), ("a.keymap", "a.json", "b.keymap", "b.json")])
def test_locate_errors(tmp_path, names):
    with pytest.raises(TargetError):
        locate(make(tmp_path, *names))
