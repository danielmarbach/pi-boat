FROM ubuntu:24.04
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates openssh-server sudo git python3 ripgrep procps \
 && rm -rf /var/lib/apt/lists/* /etc/ssh/ssh_host_* \
 && useradd -m -s /bin/bash user \
 && echo 'user ALL=(ALL) NOPASSWD: ALL' > /etc/sudoers.d/user \
 && printf 'PasswordAuthentication no\nKbdInteractiveAuthentication no\nPermitRootLogin no\n' > /etc/ssh/sshd_config.d/pi-boat-test.conf \
 && mkdir -p /run/sshd
CMD ["sh", "-c", "ssh-keygen -A && exec /usr/sbin/sshd -D -e"]
