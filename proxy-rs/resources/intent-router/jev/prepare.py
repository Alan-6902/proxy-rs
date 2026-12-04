#!/usr/bin/env python3
"""把合并好 LoRA 的 JEV-9B（bf16）量化成 8 位，存成意图路由本机预判用的模型目录。

源目录 = 在 PyTorch 里把 autotrust/JEV-9B 的 adapter 合并进 Qwen3.5-9B 后保存的目录，
须带 head.safetensors、calibration.json、judge_config.json 和分词器文件。
用法：python -I prepare.py <源目录> <目标目录>
"""

import json
import shutil
import sys
from pathlib import Path

import mlx.core as mx
import mlx.nn as nn
from mlx_lm.utils import load_model, save_model

MODEL_TYPE = "qwen3_5"
QUANTIZATION = {"group_size": 64, "bits": 8}
SIDE_FILES = (
    "head.safetensors",
    "calibration.json",
    "judge_config.json",
    "tokenizer.json",
    "tokenizer_config.json",
    "chat_template.jinja",
)


def main():
    if len(sys.argv) != 3:
        print(__doc__)
        sys.exit(2)
    source, dest = Path(sys.argv[1]).expanduser(), Path(sys.argv[2]).expanduser()
    if dest.exists() and any(dest.iterdir()):
        sys.exit(f"目标目录不是空的：{dest}")
    model, _ = load_model(source, model_config={"model_type": MODEL_TYPE})
    # 只量化线性层，词嵌入保持 bf16（与实测时的 8 位配置一致）
    nn.quantize(model, class_predicate=lambda _, m: isinstance(m, nn.Linear), **QUANTIZATION)
    mx.eval(model.parameters())
    save_model(dest, model, donate_model=True)
    config = json.loads((source / "config.json").read_text(encoding="utf-8"))
    config["model_type"] = MODEL_TYPE
    config["quantization"] = dict(QUANTIZATION)
    (dest / "config.json").write_text(json.dumps(config, ensure_ascii=False, indent=2), encoding="utf-8")
    for name in SIDE_FILES:
        if (source / name).exists():
            shutil.copy2(source / name, dest / name)
    print(f"已写入 {dest}")


if __name__ == "__main__":
    main()
