# Diagram icon credits

`scripts/render-diagrams.ts` turns the `:k8s-<name>:` and `:si-<slug>:` tokens in the `.mmd`
sources into icons.

## Kubernetes icons (`k8s/`)

- Source: [kubernetes/community](https://github.com/kubernetes/community), commit
  `a620d469b204a55912856084eae1f92a299b4852`, folders `icons/svg/resources/unlabeled/` and
  `icons/svg/infrastructure_components/unlabeled/` (`node.svg`).
- Files: `cm`, `crd`, `cronjob`, `deploy`, `ds`, `job`, `node`, `ns`, `pvc`, `sa`, `secret`,
  `sts`, `svc`, `user`, `vol` (`.svg`), stored unchanged. The render script optimises them with
  SVGO at render time.
- License: Apache-2.0 or CC-BY-4.0, at your choice (see `icons/README.md` in that repository).
  Attribution: "Kubernetes Icons Set" by The Kubernetes Authors, CC BY 4.0.
- The Kubernetes logo is a registered trademark of The Linux Foundation; its use is subject to
  the [Linux Foundation Trademark Usage Guidelines](https://www.linuxfoundation.org/trademark-usage/).

## Product logos (`simple-icons` package)

- Source: the [simple-icons](https://simpleicons.org/) npm package (dev dependency), drawn in each
  brand's colour from the package data: Fluent Bit, Google Chrome, Grafana, Helm, k6,
  Kubernetes, NGINX, Node.js, OpenTelemetry, PostgreSQL, Prometheus, React.
- License: CC0-1.0 for the icon data. The logos remain trademarks of their owners; simple-icons
  does not grant trademark rights. They are used here only to name the products in the diagrams.
