{
  description = "PiChamber desktop app for Pi Coding Agent";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs =
    { self, nixpkgs }:
    let
      systems = [
        "x86_64-linux"
        "aarch64-linux"
      ];
      forAllSystems = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
    in
    {
      packages = forAllSystems (pkgs: rec {
        pichamber = pkgs.callPackage ./nix/package.nix { };
        default = pichamber;
      });

      overlays.default = final: _prev: {
        pichamber = final.callPackage ./nix/package.nix { };
      };
    };
}
