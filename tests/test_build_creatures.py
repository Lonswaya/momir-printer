import json

from scripts.build_creatures import build_creatures


def test_marks_only_alchemy_set_printings(tmp_path):
    cards = {
        "data": {
            "Alchemy Creature": [{
                "name": "Alchemy Creature",
                "types": ["Creature"],
                "manaValue": 2,
                "printings": ["YSOS"],
            }],
            "HBG Creature": [{
                "name": "HBG Creature",
                "types": ["Creature"],
                "manaValue": 2,
                "printings": ["HBG"],
            }],
            "Promo Creature": [{
                "name": "Promo Creature",
                "types": ["Creature"],
                "manaValue": 2,
                "printings": ["PONE"],
            }],
            "Reprinted Creature": [{
                "name": "Reprinted Creature",
                "types": ["Creature"],
                "manaValue": 2,
                "printings": ["HBG", "CLB"],
            }],
        }
    }
    input_path = tmp_path / "AtomicCards.json"
    output_path = tmp_path / "creatures.json"
    input_path.write_text(json.dumps(cards), encoding="utf-8")

    build_creatures(str(input_path), str(output_path))

    output = json.loads(output_path.read_text(encoding="utf-8"))
    creatures = {creature["n"]: creature for creature in output["2"]}
    assert creatures["Alchemy Creature"]["a"] is True
    assert creatures["HBG Creature"]["a"] is True
    assert "a" not in creatures["Promo Creature"]
    assert "a" not in creatures["Reprinted Creature"]
