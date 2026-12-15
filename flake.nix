{
  description = "Live preview and editor for ZMK keymaps";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";

  outputs =
    { self, nixpkgs }:
    let
      systems = [
        "aarch64-darwin"
        "x86_64-darwin"
        "aarch64-linux"
        "x86_64-linux"
      ];
      forAllSystems = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
    in
    {
      packages = forAllSystems (pkgs: rec {
        mappinger = pkgs.buildGoModule {
          pname = "mappinger";
          version = self.shortRev or self.dirtyShortRev or "dev";
          # ビルドに要るファイルだけを渡す (README などを変えても作り直さない)
          src = pkgs.lib.fileset.toSource {
            root = ./.;
            fileset = pkgs.lib.fileset.unions [
              ./go.mod
              ./main.go
              ./state.go
              ./server.go
              ./internal
              ./web
            ];
          };
          vendorHash = null; # 標準ライブラリだけで、外部の Go モジュールは使っていない
          meta = {
            license = pkgs.lib.licenses.gpl3Plus;
            description = "Live preview and editor for ZMK keymaps";
            homepage = "https://github.com/bugizbro/mappinger";
            mainProgram = "mappinger";
          };
        };
        default = mappinger;
      });

      # nix flake check: Go 側 (ビルド時にテストが走る) と、画面側のロジックのテスト
      checks = forAllSystems (pkgs: {
        go = self.packages.${pkgs.stdenv.hostPlatform.system}.mappinger;
        web = pkgs.runCommand "mappinger-web-tests" { nativeBuildInputs = [ pkgs.nodejs ]; } ''
          cp -r ${./web} web
          cp -r ${./test} test
          cp ${./package.json} package.json
          node --test test/*.test.js
          touch $out
        '';
        # import の漏れや打ち間違い (未定義の名前) が無いこと
        names = pkgs.runCommand "mappinger-web-names" { nativeBuildInputs = [ pkgs.typescript ]; } ''
          cp -r ${./web} web
          cp ${./tsconfig.json} tsconfig.json
          sh ${./scripts/check-names.sh}
          touch $out
        '';
      });

      devShells = forAllSystems (pkgs: {
        default = pkgs.mkShell {
          packages = [
            pkgs.go
            pkgs.gopls
            pkgs.git # go build が版の情報を埋め込むのに使う (macOS の /usr/bin/git はこのシェルでは動かない)
            pkgs.nodejs # 画面側のロジックのテスト (node --test) 用
            pkgs.typescript # scripts/check-names.sh 用
          ];
        };
      });
    };
}
