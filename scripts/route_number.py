import argparse
import subprocess


def main():
    parser = argparse.ArgumentParser(
        description="Pipe a generated number to figlet if odd, or cowsay if even."
    )
    parser.add_argument("generator", help="Path to the random-number executable")
    parser.add_argument("figlet", help="Path to the figlet executable")
    parser.add_argument("cowsay", help="Path to the cowsay executable")
    args = parser.parse_args()

    generated = subprocess.run(
        [args.generator], capture_output=True, text=True, check=True
    ).stdout
    number = int(generated.strip())
    renderer = args.figlet if number % 2 else args.cowsay
    # subprocess creates a stdin pipe for the selected renderer.
    subprocess.run([renderer], input=generated, text=True, check=True)


if __name__ == "__main__":
    main()
