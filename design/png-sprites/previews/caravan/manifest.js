window.STRIP_MANIFEST = {
  "id": "caravan",
  "family": "vehicle",
  "cellWidth": 192,
  "cellHeight": 192,
  "cols": 8,
  "rows": 6,
  "baseline": 176,
  "restHeight": 64.0,
  "states": {
    "idle": {
      "row": 0,
      "frames": 1,
      "fps": 4,
      "loop": true,
      "note": ""
    },
    "damage": {
      "row": 1,
      "frames": 4,
      "fps": 1,
      "loop": false,
      "note": ""
    },
    "move": {
      "row": 2,
      "frames": 6,
      "fps": 8,
      "loop": true,
      "note": ""
    },
    "fire": {
      "row": 3,
      "frames": 8,
      "fps": 8,
      "loop": false,
      "note": ""
    },
    "hit": {
      "row": 4,
      "frames": 4,
      "fps": 8,
      "loop": false,
      "note": ""
    },
    "wreck": {
      "row": 5,
      "frames": 3,
      "fps": 4,
      "loop": false,
      "note": ""
    }
  },
  "sheet": "sheet.png",
  "mask": "mask.png",
  "facing": "right"
};
