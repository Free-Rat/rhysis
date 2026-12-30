{
  description = "JSON Lines process graphs, packaged by Nix and run by Rust";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs = { self, nixpkgs }:
    let
      systems = [ "x86_64-linux" "aarch64-linux" "x86_64-darwin" "aarch64-darwin" ];
      forAllSystems = nixpkgs.lib.genAttrs systems;
    in
    {
      # Protocol-speaking nodes only; graph documents name them through the catalog.
      rhysisNodes = forAllSystems (system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
          schemas = import ./schemas { inherit pkgs; };
        in
        {
          generator = import ./nodes/generator { inherit pkgs schemas; };
          condition = import ./nodes/condition { inherit pkgs schemas; };
          figlet = import ./nodes/figlet { inherit pkgs schemas; };
          cowsay = import ./nodes/cowsay { inherit pkgs schemas; };
          square = import ./nodes/square { inherit pkgs schemas; };
          double = import ./nodes/double { inherit pkgs schemas; };
          gather = import ./nodes/gather { inherit pkgs schemas; };
        });

      packages = forAllSystems (system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
          schemas = import ./schemas { inherit pkgs; };
          nodes = self.rhysisNodes.${system};
          catalog = import ./nodes/catalog.nix { inherit pkgs; };
          implement = import ./nodes/implement { inherit pkgs schemas; };
        in
        {
          engine = pkgs.rustPlatform.buildRustPackage {
            pname = "rhysis";
            version = "0.1.0";
            src = pkgs.lib.fileset.toSource {
              root = ./engine;
              fileset = pkgs.lib.fileset.unions [
                ./engine/Cargo.toml ./engine/Cargo.lock ./engine/crates
              ];
            };
            cargoLock.lockFile = ./engine/Cargo.lock;
            cargoBuildFlags = [ "-p" "rhysis" "-p" "rhysis-server" ];
            meta.mainProgram = "rhysis";
          };
          shell = pkgs.rustPlatform.buildRustPackage {
            pname = "rhysis-shell";
            inherit (self.packages.${system}.engine) version src;
            cargoLock.lockFile = ./engine/Cargo.lock;
            cargoBuildFlags = [ "-p" "rhysis-shell" ];
            cargoTestFlags = [ "-p" "rhysis-shell" ];
            meta.mainProgram = "rhysis-shell";
          };
          # Source edits do not rebuild the installed development dependencies.
          ui-deps = pkgs.buildNpmPackage {
            pname = "rhysis-ui-deps";
            version = "0.1.0";
            src = pkgs.lib.fileset.toSource {
              root = ./ui;
              fileset = pkgs.lib.fileset.unions [ ./ui/package.json ./ui/package-lock.json ];
            };
            npmDepsHash = "sha256-24UN4uQAmXYJx2iNf/aOr2PrTgvsaOy9ePp9mXOEJIc=";
            dontNpmBuild = true;
            installPhase = ''
              runHook preInstall
              mkdir -p "$out"
              cp -r node_modules package.json package-lock.json "$out/"
              runHook postInstall
            '';
          };
          ui = pkgs.buildNpmPackage rec {
            pname = "rhysis-ui";
            version = "0.1.0";
            # Rooted at the repository so the tests can read the VM spec corpus
            # they share with the engine; the build runs in ui/.
            src = pkgs.lib.fileset.toSource {
              root = ./.;
              fileset = pkgs.lib.fileset.unions [
                ./ui/package.json ./ui/package-lock.json ./ui/index.html
                ./ui/tsconfig.json ./ui/vite.config.ts ./ui/src ./ui/public
                ./engine/crates/core/testdata/vm-specs.json
              ];
            };
            sourceRoot = "${src.name}/ui";
            npmDeps = self.packages.${system}.ui-deps.npmDeps;
            doCheck = true;
            checkPhase = "npm test";
            installPhase = "mkdir -p $out; cp -r dist/. $out/";
          };
          server = pkgs.writeShellApplication {
            name = "rhysis-server";
            text = ''
              exec ${self.packages.${system}.engine}/bin/rhysis-server \
                --catalog ${self.packages.${system}.catalog} \
                --engine ${self.packages.${system}.engine}/bin/rhysis \
                --shell ${self.packages.${system}.shell}/bin/rhysis-shell \
                --ui ${self.packages.${system}.ui} "$@"
            '';
          };
          parity-bundle = pkgs.runCommand "parity.bundle.json" {} ''
            ${self.packages.${system}.engine}/bin/rhysis bundle ${./graphs/parity.json} \
              --catalog ${self.packages.${system}.catalog} > "$out"
          '';
          parallel-bundle = pkgs.runCommand "parallel.bundle.json" {} ''
            ${self.packages.${system}.engine}/bin/rhysis bundle ${./graphs/parallel.json} \
              --catalog ${self.packages.${system}.catalog} > "$out"
          '';
          inherit (nodes) generator condition square double gather;
          figlet-node = nodes.figlet;
          cowsay-node = nodes.cowsay;
          number-record-schema = schemas.number-record;
          # Schema files by name, for the local node overlay (scripts/local-catalog.py).
          schemas = pkgs.linkFarm "rhysis-schemas"
            (pkgs.lib.mapAttrsToList (name: path: { name = "${name}.schema.json"; inherit path; }) schemas);
          catalog = catalog nodes;
          # Implement nodes are parameterized per issue, so they get their own catalog.
          implement-catalog = catalog (pkgs.lib.mapAttrs'
            (issue: after: pkgs.lib.nameValuePair "implement-issue-${issue}"
              (implement { issue = pkgs.lib.toInt issue; inherit after; }))
            (builtins.fromJSON (builtins.readFile ./graphs/issues.json)));
          implement-graph = pkgs.writeText "implement-graph.json" (builtins.toJSON
            (import ./graphs/implement.nix { inherit (pkgs) lib; }));
        });

      apps = forAllSystems (system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
          packages = self.packages.${system};
          # Work against the live checkout, with dependencies installed by Nix.
          uiCommand = name: command: {
            type = "app";
            program = pkgs.lib.getExe (pkgs.writeShellApplication {
              inherit name;
              runtimeInputs = [ pkgs.nodejs pkgs.coreutils ];
              text = ''
                if [ -f ui/package.json ]; then
                  cd ui
                elif [ ! -f package.json ] || [ ! -f ../flake.nix ]; then
                  echo "Run ${name} from the rhysis repository or its ui directory." >&2
                  exit 1
                fi
                for manifest in package.json package-lock.json; do
                  if ! cmp -s "$manifest" "${packages.ui-deps}/$manifest"; then
                    echo "$manifest differs from the Nix dependencies; rerun nix run path:.#${name} from the repository root." >&2
                    exit 1
                  fi
                done
                if [ -e node_modules ] && [ ! -L node_modules ]; then
                  backup=$(mktemp -d .node_modules-before-nix.XXXXXX)
                  mv node_modules "$backup/"
                  echo "Previous node_modules preserved in $PWD/$backup/" >&2
                fi
                ln -sfn "${packages.ui-deps}/node_modules" node_modules
                export PATH="$PWD/node_modules/.bin:$PATH"
                ${command}
              '';
            });
          };
          pipeline = pkgs.writeShellApplication {
            name = "random-art";
            text = ''
              exec ${packages.engine}/bin/rhysis run ${./graphs/parity.json} \
                --catalog ${packages.catalog} --text "$@"
            '';
          };
          parallel = pkgs.writeShellApplication {
            name = "parallel-art";
            text = ''
              exec ${packages.engine}/bin/rhysis run ${./graphs/parallel.json} \
                --catalog ${packages.catalog} --text "$@"
            '';
          };
          # Run from the repository to implement: each node works in a git worktree.
          implement = pkgs.writeShellApplication {
            name = "implement-issues";
            text = ''
              exec ${packages.engine}/bin/rhysis run ${packages.implement-graph} \
                --catalog ${packages.implement-catalog} --json "$@"
            '';
          };
          # Local, supervised use: directory nodes merged into a catalog without a
          # Nix build per edit, from local-nodes/ (checkout as the cwd) or named
          # with --node NAME=DIR (any cwd). The merge helper is the packaged copy.
          # The rules and the process model are in scripts/rhysis-local.py.
          local = pkgs.writeShellApplication {
            name = "rhysis-local";
            runtimeInputs = [ pkgs.python3 pkgs.git pkgs.curl pkgs.gawk pkgs.coreutils ];
            text = ''
              export RHYSIS_FORGEJO_API=${./scripts/forgejo-api.sh}
              exec python3 -I ${./scripts/rhysis-local.py} ${packages.engine}/bin \
                ${packages.shell}/bin/rhysis-shell \
                ${packages.catalog} ${packages.schemas} ${packages.ui} \
                ${./scripts/local-catalog.py} "$@"
            '';
          };
          issues = pkgs.writeShellApplication {
            name = "issues";
            runtimeInputs = [ pkgs.tea ];
            text = ''
              exec tea issues "$@"
            '';
          };
          # Trusted local builds of a graph with explicit nodes; nix comes from PATH.
          buildCommand = name: command: pkgs.writeShellApplication {
            inherit name;
            runtimeInputs = [ pkgs.python3 ];
            text = ''
              exec python3 ${./scripts/rhysis-build.py} ${packages.engine}/bin/rhysis ${command} "$@"
            '';
          };
          login = pkgs.writeShellApplication {
            name = "login";
            runtimeInputs = [ pkgs.coreutils pkgs.tea ];
            # The token comes from stdin (a no-echo prompt on a terminal) and
            # reaches tea through its environment, never through any argv.
            text = ''
              set +x  # an inherited SHELLOPTS xtrace would print the token
              host="''${FORGEJO_HOST:-https://git.free-rat.dev}"
              usage() {
                echo "usage: nix run .#login   (paste the token at the prompt, or pipe it on stdin)" >&2
                echo "create one at $host/user/settings/applications" >&2
                echo "scopes: read/write on 'issue' and 'repository'" >&2
                exit 1
              }
              if [ $# -gt 0 ]; then
                echo "the token is read from stdin, not from arguments" >&2
                usage
              fi
              token=
              if [ -t 0 ]; then
                IFS= read -rs -p "Forgejo token for $host: " token || true
                echo >&2
              else
                IFS= read -r token || true
              fi
              # Tokens are hex; drop a pasted CR or stray spaces, which tea would
              # otherwise store and send as part of the token.
              token="''${token//[[:space:]]/}"
              [ -n "$token" ] || usage
              # tea creates the file 0600 but keeps the mode of an existing one.
              umask 077
              dir="''${XDG_CONFIG_HOME:-$HOME/.config}/tea"
              mkdir -p "$dir"
              chmod 700 "$dir"
              [ ! -e "$dir/config.yml" ] || chmod 600 "$dir/config.yml"
              GITEA_SERVER_TOKEN="$token" tea login add --name free-rat --url "$host"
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
          # nix run path:.#local -- serve|run GRAPH ...|check GRAPH [--node NAME=DIR]...
          local = {
            type = "app";
            program = "${local}/bin/rhysis-local";
          };
          engine = {
            type = "app";
            program = "${packages.engine}/bin/rhysis";
          };
          # nix run .#build -- GRAPH --node NAME=INSTALLABLE|/nix/store/... [--out-link PATH]
          build = {
            type = "app";
            program = pkgs.lib.getExe (buildCommand "rhysis-build" "build");
          };
          # nix run .#built -- /nix/store/...-rhysis-graph [--input NODE.PORT JSON ...]
          built = {
            type = "app";
            program = pkgs.lib.getExe (buildCommand "rhysis-built" "built");
          };
          server = {
            type = "app";
            program = "${packages.server}/bin/rhysis-server";
          };
          verify-execution = {
            type = "app";
            program = pkgs.lib.getExe (pkgs.writeShellApplication {
              name = "verify-execution";
              text = ''
                exec ${pkgs.python3.withPackages (ps: [ ps.hypothesis ])}/bin/python3 ${./tests/test_equivalence.py} \
                  --engine ${packages.engine}/bin/rhysis --catalog ${packages.catalog} \
                  --shell ${packages.shell}/bin/rhysis-shell \
                  --local ${self.apps.${system}.local.program} --parallel ${./graphs/parallel.json} \
                  --schemas ${packages.schemas} --script ${./scripts/rhysis-build.py} \
                  --build ${self.apps.${system}.build.program} --built ${self.apps.${system}.built.program} "$@"
              '';
            });
          };
          # The runner loads TS config without writing .vite-temp into node_modules.
          ui-dev = uiCommand "ui-dev" ''exec vite --configLoader runner "$@"'';
          ui-test = uiCommand "ui-test" ''exec vitest run --configLoader runner "$@"'';
          ui-typecheck = uiCommand "ui-typecheck" ''exec tsc --noEmit "$@"'';
          ui-browser-check = uiCommand "ui-browser-check" ''
            tsc --noEmit
            vite build --configLoader runner
            exec node scripts/browser-check.mjs --no-build "$@"
          '';
          ui-server-browser-check = uiCommand "ui-server-browser-check" ''
            tsc --noEmit
            vite build --configLoader runner
            exec node scripts/server-browser-check.mjs \
              ${packages.engine}/bin/rhysis-server ${packages.engine}/bin/rhysis \
              ${packages.shell}/bin/rhysis-shell \
              ${packages.catalog} ${./graphs/parallel.json} "$@"
          '';
          ui-examples = uiCommand "ui-examples" ''exec node scripts/write-examples.mjs "$@"'';
          ui-mock = uiCommand "ui-mock" ''
            vite build --configLoader runner
            exec node scripts/mock-server.mjs "$@"
          '';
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
          # nix run .#login   (token on stdin or at a no-echo prompt)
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
              pkgs.tea pkgs.jq pkgs.curl pkgs.nodejs
            ];
          };
        });

      checks = forAllSystems (system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
          packages = self.packages.${system};
        in {
          ui = packages.ui;
          # Nested Nix builds are unavailable in the sandbox, so the artifact files
          # come from rhysis-build.py's prepare(); `nix run .#verify-execution`
          # runs the same tests against a real `nix build` artifact.
          equivalence = pkgs.runCommand "rhysis-equivalence-check" {} ''
            ${self.apps.${system}.verify-execution.program} --sandbox -v
            touch "$out"
          '';
          build = pkgs.runCommand "rhysis-build-check" {} ''
            ${pkgs.python3}/bin/python3 ${./tests/test_build.py} \
              --script ${./scripts/rhysis-build.py} \
              --engine ${packages.engine}/bin/rhysis \
              --graph ${./graphs/parity.json} \
              --catalog ${packages.catalog} \
              --node generator=${packages.generator} \
              --node condition=${packages.condition} \
              --node figlet=${packages.figlet-node} \
              --node cowsay=${packages.cowsay-node} -v
            touch "$out"
          '';
          server = let
            anySchema = pkgs.writeText "any.schema.json" (builtins.toJSON {
              "$schema" = "https://json-schema.org/draft/2020-12/schema";
            });
            # Trusted nodes for server-managed children, only in this check's catalog.
            managedNode = name: directory: import ./nodes/package.nix { inherit pkgs; } {
              inherit name directory;
              inputs.value.schema = "${anySchema}";
              outputs.value.schema = "${anySchema}";
            };
            managedNodes = import ./nodes/catalog.nix { inherit pkgs; } {
              managed-parent = managedNode "managed-parent" ./tests/managed/parent;
              managed-child = managedNode "managed-child" ./tests/managed/child;
            };
            fixtures = pkgs.runCommand "restricted-graphs" { nativeBuildInputs = [ pkgs.jq ]; } ''
              mkdir "$out"
              jq --slurpfile managed ${managedNodes} \
                '. + $managed[0]' \
                ${packages.catalog} > "$out/catalog.json"
              # The parent may start "child" but not "other".
              for graph in parent:managed-parent child:managed-child other:managed-child; do
                jq --arg name "''${graph%%:*}" --arg package "''${graph#*:}" \
                  '{version:1, edges:[], nodes:{($name):{
                    package:{name:$package, hash:.[$package].hash}
                  }}}' "$out/catalog.json" > "$out/''${graph%%:*}"
              done
              for name in a b; do
                jq --arg name "$name" '{version:1, edges:[], nodes:{($name):{
                  package:{name:"generator", hash:.generator.hash}
                }}}' ${packages.catalog} > "$out/$name"
              done
              jq '.nodes.a.package = "generator"' "$out/a" > "$out/unpinned"
              jq '.vm = {version:1,kind:"worker",entrypoint:{
                path:"/nix/store/00000000000000000000000000000000-x/bin/x",args:[]},
                packages:[],vcpu:1,memMiB:512,diskMiB:0,deadlineS:600,
                network:"none",roles:[],workspace:false}' "$out/a" > "$out/vm"
              jq '.nodes.a.vm = .vm | del(.vm)' "$out/vm" > "$out/node-vm"
              sed 's/"nodes": {/&"a": {"package": "generator"}, /' "$out/a" > "$out/repeated-node"
            '';
          in pkgs.runCommand "rhysis-server-check" {} ''
            ${pkgs.python3}/bin/python3 ${./tests/test_server.py} \
              --fixtures ${fixtures} \
              --server ${packages.engine}/bin/rhysis-server \
              --shell ${packages.shell}/bin/rhysis-shell \
              --engine ${packages.engine}/bin/rhysis \
              --catalog ${packages.catalog} \
              --parallel ${./graphs/parallel.json} -v
            touch "$out"
          '';
          local = pkgs.runCommand "rhysis-local-check" { nativeBuildInputs = [ pkgs.git ]; } ''
            ${pkgs.python3}/bin/python3 ${./tests/test_local.py} \
              --server ${packages.engine}/bin/rhysis-server \
              --shell ${packages.shell}/bin/rhysis-shell \
              --engine ${packages.engine}/bin/rhysis \
              --catalog ${packages.catalog} \
              --schemas ${packages.schemas} \
              --script ${./scripts/local-catalog.py} \
              --supervisor ${./scripts/rhysis-local.py} \
              --nodes ${./local-nodes} \
              --graph ${./graphs/local-toy.json} \
              --launcher ${self.apps.${system}.local.program} -v
            touch "$out"
          '';
          shell = pkgs.runCommand "rhysis-shell-check" {} ''
            ${pkgs.python3}/bin/python3 ${./tests/test_shell.py} \
              --shell ${packages.shell}/bin/rhysis-shell \
              --interpreter ${pkgs.runtimeShell} \
              --engine ${packages.engine}/bin/rhysis \
              --catalog ${packages.catalog} \
              --graph ${./graphs/parity.json} -v
            touch "$out"
          '';
          demo = pkgs.runCommand "rhysis-demo-check" {} ''
            ${pkgs.python3}/bin/python3 ${./tests/test_demo.py} \
              --engine ${packages.engine}/bin/rhysis \
              --catalog ${packages.catalog} \
              --parity ${./graphs/parity.json} \
              --parallel ${./graphs/parallel.json} -v
            touch "$out"
          '';
        } // pkgs.lib.optionalAttrs pkgs.stdenv.hostPlatform.isLinux {
          # The test reads /proc to look for the token in other processes' argv.
          login = pkgs.runCommand "rhysis-login-check" {
            nativeBuildInputs = [ pkgs.bash pkgs.curl pkgs.gawk ];
          } ''
            ${pkgs.python3}/bin/python3 ${./tests/test_login.py} \
              --login ${self.apps.${system}.login.program} \
              --forgejo-api ${./scripts/forgejo-api.sh} -v
            touch "$out"
          '';
          # The test reads /proc to find the token in other processes.
          forgejo-api = pkgs.runCommand "rhysis-forgejo-api-check" {
            nativeBuildInputs = [ pkgs.bash pkgs.curl pkgs.gawk ];
          } ''
            ${pkgs.python3}/bin/python3 ${./tests/test_forgejo_api.py} \
              --script ${./scripts/forgejo-api.sh} -v
            touch "$out"
          '';
        });
    };
}
