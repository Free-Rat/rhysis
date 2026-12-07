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
          ui = pkgs.buildNpmPackage {
            pname = "rhysis-ui";
            version = "0.1.0";
            src = pkgs.lib.fileset.toSource {
              root = ./ui;
              fileset = pkgs.lib.fileset.unions [
                ./ui/package.json ./ui/package-lock.json ./ui/index.html
                ./ui/tsconfig.json ./ui/vite.config.ts ./ui/src ./ui/public
              ];
            };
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
          # Local, supervised use: directory nodes (local-nodes/) merged into the
          # catalog without a Nix build per edit. Needs the checkout as the cwd.
          # Each invocation gets its own private catalog snapshot, removed on exit.
          local = pkgs.writeShellApplication {
            name = "rhysis-local";
            runtimeInputs = [ pkgs.python3 pkgs.git pkgs.curl pkgs.gawk pkgs.coreutils pkgs.util-linux ];
            text = ''
              usage="usage: rhysis-local run|check|serve [args]"
              root=$(pwd)
              [ -d "$root/local-nodes" ] || { echo "run from the repository root" >&2; exit 1; }
              export RHYSIS_ROOT=$root
              umask 077
              cmd=''${1:?$usage}; shift
              case "$cmd" in run | check | serve) ;; *) echo "$usage" >&2; exit 1 ;; esac
              args=("$@")
              state="''${XDG_STATE_HOME:-$HOME/.local/state}/rhysis/local"
              for i in "''${!args[@]}"; do
                value=''${args[$((i + 1))]:-}
                case "''${args[$i]}" in
                  --catalog) echo "rhysis-local builds the catalog itself; drop --catalog" >&2; exit 1 ;;
                  --listen)
                    # The server has no authentication and runs local nodes with this
                    # user's environment, so it listens on a literal loopback IP only
                    # (a hostname would be resolved by the server).
                    host=
                    if [[ $value =~ ^(\[([0-9a-fA-F:]+)\]|([0-9.]+)):[0-9]{1,5}$ ]]; then
                      host=''${BASH_REMATCH[2]}''${BASH_REMATCH[3]}
                    fi
                    loopback='import ipaddress, sys; sys.exit(not ipaddress.ip_address(sys.argv[1]).is_loopback)'
                    if [ -z "$host" ] || ! python3 -c "$loopback" "$host" 2>/dev/null; then
                      echo "rhysis-local serve listens on a loopback IP only (127.0.0.1:PORT or [::1]:PORT)" >&2
                      exit 1
                    fi ;;
                  --state-dir) state=$value ;;
                esac
              done
              if [ "$cmd" = serve ]; then
                # One server per state directory: a starting server fails the
                # running records it finds, which would break another server's runs.
                mkdir -p "$state"
                exec 9>>"$state/.rhysis-local.lock"
                flock -n 9 || { echo "another rhysis-local serve uses $state" >&2; exit 1; }
              fi
              snapshot=$(mktemp -d -t rhysis-local.XXXXXX)
              trap 'rm -rf "$snapshot"' EXIT
              shopt -s nullglob
              node_dirs=("$root"/local-nodes/*/)
              catalog="$snapshot/catalog.json"
              python3 "$root/scripts/local-catalog.py" ${packages.catalog} "$snapshot/nodes" \
                ${packages.schemas} "''${node_dirs[@]}" > "$catalog" 9>&-
              case "$cmd" in
                run) command=(${packages.engine}/bin/rhysis run "''${args[@]}" --catalog "$catalog") ;;
                check) command=(${packages.engine}/bin/rhysis check "''${args[@]}" --catalog "$catalog") ;;
                serve) command=(${packages.engine}/bin/rhysis-server --catalog "$catalog"
                  --ui ${packages.ui} --state-dir "$state" "''${args[@]}") ;;
              esac
              # Not exec: the snapshot must outlive everything the command starts.
              # The command runs in its own process group (job control); a signal
              # stops the whole group, and the snapshot goes only once it is empty.
              set -m
              group=
              term() { [ -z "$group" ] || kill -TERM -- "-$group" 2>/dev/null || true; }
              # The first signal sends TERM to the group and starts a timer: an
              # engine or server that ignores TERM gets KILL 5 s later, so the
              # launcher never waits forever. A signal that comes before the group
              # exists is kept in `stopping` and acted on once it does.
              killer=
              stopping=
              # Called only from the trap below, which shellcheck does not follow.
              # shellcheck disable=SC2329
              stop() {
                stopping=1
                [ -n "$group" ] || return 0
                term
                if [ -z "$killer" ]; then
                  { sleep 5; kill -KILL -- "-$group" 2>/dev/null; } < /dev/null > /dev/null 2>&1 9>&- &
                  killer=$!
                fi
              }
              trap stop INT TERM HUP
              # fd 9 is the serve lock: the launcher holds it, so a detached process
              # started by a node cannot keep it after the launcher exits.
              "''${command[@]}" < /dev/null 9>&- &
              group=$!
              if [ -n "$stopping" ]; then stop; fi
              status=0
              # -f: wait for the exit; under job control a plain wait also returns on a stop.
              wait -f "$group" || status=$?
              # A trapped signal interrupts wait; wait again for the real exit.
              while kill -0 "$group" 2>/dev/null; do wait -f "$group" || status=$?; done
              term
              for _ in $(seq 50); do kill -0 -- "-$group" 2>/dev/null || break; sleep 0.1; done
              kill -KILL -- "-$group" 2>/dev/null || true
              # The timer is its own process group (job control); stop it with its sleep.
              if [ -n "$killer" ]; then kill -- "-$killer" 2>/dev/null || true; fi
              exit "$status"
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
          # nix run path:.#local -- serve|run GRAPH ...|check GRAPH
          local = {
            type = "app";
            program = "${local}/bin/rhysis-local";
          };
          engine = {
            type = "app";
            program = "${packages.engine}/bin/rhysis";
          };
          server = {
            type = "app";
            program = "${packages.server}/bin/rhysis-server";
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
          server = pkgs.runCommand "rhysis-server-check" {} ''
            ${pkgs.python3}/bin/python3 ${./tests/test_server.py} \
              --server ${packages.engine}/bin/rhysis-server \
              --engine ${packages.engine}/bin/rhysis \
              --catalog ${packages.catalog} \
              --parallel ${./graphs/parallel.json} -v
            touch "$out"
          '';
          local = pkgs.runCommand "rhysis-local-check" { nativeBuildInputs = [ pkgs.git ]; } ''
            ${pkgs.python3}/bin/python3 ${./tests/test_local.py} \
              --server ${packages.engine}/bin/rhysis-server \
              --engine ${packages.engine}/bin/rhysis \
              --catalog ${packages.catalog} \
              --schemas ${packages.schemas} \
              --script ${./scripts/local-catalog.py} \
              --nodes ${./local-nodes} \
              --graph ${./graphs/local-toy.json} \
              --launcher ${self.apps.${system}.local.program} -v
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
        });
    };
}
