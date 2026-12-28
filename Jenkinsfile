pipeline {
    agent { label 'linux-build' }

    options {
        timestamps()
        timeout(time: 15, unit: 'MINUTES')
        disableConcurrentBuilds()
        buildDiscarder(logRotator(numToKeepStr: '15'))
    }

    environment {
        PATH       = "/usr/bin:${env.PATH}"
        REGISTRY   = 'ghcr.io'
        IMAGE_NAME = 'muhammadnoor2005/bluegreen-api'
        APP_HOST   = '192.168.122.147' // Server 2 IP
    }

    stages {
        stage('Checkout & Tag') {
            steps {
                checkout scm
                script {
                    env.GIT_SHA   = sh(script: 'git rev-parse --short HEAD', returnStdout: true).trim()
                    env.IMAGE_REF = "${env.REGISTRY}/${env.IMAGE_NAME}:${env.GIT_SHA}"
                }
            }
        }

        stage('Secret Scan (Gitleaks)') {
            steps {
                sh 'gitleaks detect --source . --no-banner --redact --exit-code 1'
            }
        }

        stage('Test') {
            steps {
                sh 'npm ci && npm test'
            }
        }

        stage('Build OCI Image (Buildah)') {
            steps {
                sh "buildah bud --format oci --build-arg GIT_SHA=${env.GIT_SHA} -t ${env.IMAGE_REF} ."
                sh "buildah push ${env.IMAGE_REF} docker-archive:${WORKSPACE}/image.tar:${env.IMAGE_REF}"
            }
        }

        stage('Vulnerability Gate (Trivy)') {
            steps {
                sh """
                    # 1) JSON report for the archive (never fails the build)
                    trivy image --input ${WORKSPACE}/image.tar \
                      --scanners vuln \
                      --severity HIGH,CRITICAL \
                      --ignore-unfixed \
                      --exit-code 0 \
                      --format json -o trivy-report.json

                    # 2) Same scan as a table in the console; this is the gate
                    trivy image --input ${WORKSPACE}/image.tar \
                      --scanners vuln \
                      --severity HIGH,CRITICAL \
                      --ignore-unfixed \
                      --exit-code 1 \
                      --format table
                """
            }
            post {
                always {
                    archiveArtifacts artifacts: 'trivy-report.json', allowEmptyArchive: true
                }
            }
        }

        stage('Push Immutable Image') {
            steps {
                withCredentials([usernamePassword(credentialsId: 'ghcr-pat', usernameVariable: 'REG_USER', passwordVariable: 'REG_PASS')]) {
                    sh '''
                        echo "$REG_PASS" | buildah login -u "$REG_USER" --password-stdin "$REGISTRY"
                        buildah push "$IMAGE_REF"
                    '''
                }
            }
        }

        stage('Blue-Green Deploy & Verify') {
            steps {
                // No SSH Agent plugin needed: the key is written to a temp file by the credentials plugin.
                withCredentials([sshUserPrivateKey(credentialsId: 'app-server-deploy-ssh', keyFileVariable: 'SSH_KEY')]) {
                    sh '''
                        ssh -i "$SSH_KEY" -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new \
                          deploy@"$APP_HOST" "/opt/app/deploy-blue-green.sh '$IMAGE_REF'"
                    '''
                }
            }
        }
    }

    post {
        cleanup {
            sh 'rm -f image.tar && buildah rmi -f "$IMAGE_REF" 2>/dev/null || true'
        }
    }
}
