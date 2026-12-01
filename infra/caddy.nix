{
  services.caddy = {
    enable = true;
    virtualHosts."tomasz.bijeswoja.zone".extraConfig = ''
      redir https://free-rat.dev{uri}
    '';
    virtualHosts."tomek.bijeswoja.zone".extraConfig = ''
      redir https://free-rat.dev{uri}
    '';
    virtualHosts."freerat.bijeswoja.zone".extraConfig = ''
      redir https://free-rat.dev{uri}
    '';
    # locja (fr-factory host service) runs on blaidd; its firewall admits
    # only maliketh (hosts/blaidd/factory.nix). It has its own Forgejo login.
    virtualHosts."locja.free-rat.dev".extraConfig = ''
      reverse_proxy blaidd.home:8090
    '';
  };
}
