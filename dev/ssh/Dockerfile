FROM alpine:3.20

RUN apk add --no-cache openssh \
    && ssh-keygen -A \
    && adduser -D tester \
    && sed -i -E \
        -e 's/^#?AllowTcpForwarding.*/AllowTcpForwarding yes/' \
        -e 's/^#?PasswordAuthentication.*/PasswordAuthentication yes/' \
        /etc/ssh/sshd_config \
    && { grep -q '^AllowTcpForwarding yes' /etc/ssh/sshd_config \
        || echo 'AllowTcpForwarding yes' >> /etc/ssh/sshd_config; }

EXPOSE 22

CMD ["sh", "-c", "test -n \"$TESTER_PASSWORD\" && echo \"tester:$TESTER_PASSWORD\" | chpasswd && exec /usr/sbin/sshd -D -e"]
