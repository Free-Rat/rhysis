{
  description = "JSON Lines process graphs, packaged by Nix and run by Rust";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs = { self, nixpkgs }:
    let
      systems = [ "x86_64-linux" "aarch64-linux" "x86_64-darwin" "aarch64-darwin" ];
      forAllSystems = nixpkgs.lib.genAttrs systems;
    in
    {
      packages = forAllSystems (system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
          schemas = import ./schemas { inherit pkgs; };
        in
        {
          engine = pkgs.rustPlatform.buildRustPackage {
            pname = "paipes";
            version = "0.1.0";
            src = pkgs.lib.fileset.toSource {
              root = ./engine;
              fileset = pkgs.lib.fileset.unions [
                ./engine/Cargo.toml ./engine/Cargo.lock ./engine/crates
              ];
            };
            cargoLock.lockFile = ./engine/Cargo.lock;
            cargoBuildFlags = [ "-p" "paipes" ];
            meta.mainProgram = "paipes";
          };
          generator = import ./nodes/generator { inherit pkgs schemas; };
          condition = import ./nodes/condition { inherit pkgs schemas; };
          figlet-node = import ./nodes/figlet { inherit pkgs schemas; };
          cowsay-node = import ./nodes/cowsay { inherit pkgs schemas; };
          square = import ./nodes/square { inherit pkgs schemas; };
          double = import ./nodes/double { inherit pkgs schemas; };
          gather = import ./nodes/gather { inherit pkgs schemas; };
          number-record-schema = schemas.number-record;
          graph = pkgs.writeText "parity-graph.json" (builtins.toJSON
            (import ./graphs/parity.nix { inherit (pkgs) lib; packages = self.packages.${system}; }));
          parallel-graph = pkgs.writeText "parallel-graph.json" (builtins.toJSON
            (import ./graphs/parallel.nix { inherit (pkgs) lib; packages = self.packages.${system}; }));
          implement-graph = pkgs.writeText "implement-graph.json" (builtins.toJSON
            (import ./graphs/implement.nix {
              inherit (pkgs) lib;
              implement = import ./nodes/implement { inherit pkgs schemas; };
            }));
        });

      apps = forAllSystems (system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
          packages = self.packages.${system};
          pipeline = pkgs.writeShellApplication {
            name = "random-art";
            text = ''
              exec ${packages.engine}/bin/paipes ${packages.graph} --text "$@"
            '';
          };
          parallel = pkgs.writeShellApplication {
            name = "parallel-art";
            text = ''
              exec ${packages.engine}/bin/paipes ${packages.parallel-graph} --text "$@"
            '';
          };
          # Run from the repository to implement: each node works in a git worktree.
          implement = pkgs.writeShellApplication {
            name = "implement-issues";
            text = ''
              exec ${packages.engine}/bin/paipes ${packages.implement-graph} --json "$@"
            '';
          };
          issues = pkgs.writeShellApplication {
            name = "issues";
            runtimeInputs = [ pkgs.tea ];
            text = ''
              exec tea issues "$@"
            '';
          };
          login = pkgs.writeShellApplication {
            name = "login";
            runtimeInputs = [ pkgs.tea ];
            text = ''
              if [ $# -lt 1 ]; then
                echo "usage: nix run .#login -- <forgejo-token>" >&2
                echo "create one at https://git.free-rat.dev/user/settings/applications" >&2
                echo "scopes: read/write on 'issue' and 'repository'" >&2
                exit 1
              fi
              tea login add --name free-rat --url https://git.free-rat.dev --token "$1"
              tea login list
            '';
          };
        in
        {
          default = self.apps.${system}.pipeline;
          pipeline = {
            type = "app";
            program = "${pipeline}/bin/random-art";
          };
          parallel = {
            type = "app";
            program = "${parallel}/bin/parallel-art";
          };
          # nix run path:.#implement
          implement = {
            type = "app";
            program = "${implement}/bin/implement-issues";
          };
          engine = {
            type = "app";
            program = "${packages.engine}/bin/paipes";
          };
          # nix run .#tea -- issues create --title "..."
          tea = {
            type = "app";
            program = pkgs.lib.getExe pkgs.tea;
          };
          # nix run .#issues -- list
          issues = {
            type = "app";
            program = "${issues}/bin/issues";
          };
          # nix run .#login -- <token>
          login = {
            type = "app";
            program = "${login}/bin/login";
          };
        });

      devShells = forAllSystems (system:
        let pkgs = nixpkgs.legacyPackages.${system}; in {
          default = pkgs.mkShell {
            packages = [
              pkgs.cargo pkgs.rustc pkgs.rustfmt pkgs.clippy pkgs.python3
              # Issue tracker (Forgejo); see docs/agents/issue-tracker.md.
              pkgs.tea pkgs.jq pkgs.curl
            ];
          };
        });

      checks = forAllSystems (system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
          packages = self.packages.${system};
        in {
          demo = pkgs.runCommand "paipes-demo-check" {} ''
            ${pkgs.python3}/bin/python3 ${./tests/test_demo.py} \
              --engine ${packages.engine}/bin/paipes \
              --parity ${packages.graph} \
              --parallel ${packages.parallel-graph} -v
            touch "$out"
          '';
        });
    };
}
