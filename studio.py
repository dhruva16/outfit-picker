# Outfit Picker photo studio: rebuilds a phone photo of a piece of clothing into a clean
# product photo, using the open-source FLUX.2 [klein] 4B image model running on this Mac (via mflux/MLX).
# Talks to the Node server over stdin/stdout, one JSON job per line. Keeps the model loaded between jobs.
import json
import os
import sys

TAG = "@@STUDIO "
QUANT = int(os.environ.get("STUDIO_QUANTIZE", "8"))
_model = None


def say(obj):
    sys.stdout.write(TAG + json.dumps(obj) + "\n")
    sys.stdout.flush()


def load():
    global _model
    if _model is None:
        from mflux.models.common.config import ModelConfig
        from mflux.models.flux2.variants import Flux2KleinEdit

        _model = Flux2KleinEdit(model_config=ModelConfig.flux2_klein_4b(), quantize=QUANT)
    return _model


def main():
    if "--warmup" in sys.argv:
        # Downloads the model the first time (several GB) and checks it loads.
        load()
        print("Photo studio model is ready.")
        return
    say({"ready": True})
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        job = {}
        try:
            job = json.loads(line)
            img = load().generate_image(
                seed=int(job["seed"]),
                prompt=job["prompt"],
                width=int(job["width"]),
                height=int(job["height"]),
                image_paths=job.get("inputs") or [job["input"]],
                num_inference_steps=int(job.get("steps", 4)),
                guidance=1.0,
            )
            img.save(job["output"], overwrite=True)
            say({"id": job.get("id"), "ok": True})
        except Exception as e:  # report and keep serving
            say({"id": job.get("id"), "ok": False, "error": str(e)[:400]})


if __name__ == "__main__":
    main()
