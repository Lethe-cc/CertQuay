# CertQuay CA 镜像：官方 smallstep/step-ca + 预置用途模板 + 首次启动自动 init/注入 claims。
# CA 密钥仍在运行期生成并持久化于卷（step-data），镜像内不含任何私钥。
FROM smallstep/step-ca:latest

COPY --chown=step:step deploy/leaf-template.json /etc/certquay/leaf-template.json
COPY --chown=step:step ca/entrypoint.sh /certquay-entrypoint.sh

ENTRYPOINT ["/bin/bash", "/certquay-entrypoint.sh"]
# 与官方镜像一致的默认启动命令
CMD ["/usr/local/bin/step-ca", "--password-file", "/home/step/secrets/password", "/home/step/config/ca.json"]
