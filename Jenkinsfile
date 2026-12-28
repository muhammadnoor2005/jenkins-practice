pipeline {
    agent { label 'linux-build' }

    options {
        timestamps()
        timeout(time: 15, unit: 'MINUTES')
        disableConcurrentBuilds()
        buildDiscarder(logRotator(numToKeepStr: '15'))
    }

    environment {
        //PATH       = "/usr/bin:${env.PATH}"
        'PATH+NODE' = '/usr/bin'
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
                sh "buildah bud --format oci -t ${env.IMAGE_REF} ."
                sh "buildah push ${env.IMAGE_REF} oci-archive:${WORKSPACE}/image.tar"
            }
        }

        stage('Vulnerability Gate (Trivy)') {
            steps {
                sh """
                    trivy image --input ${WORKSPACE}/image.tar \
                      --severity HIGH,CRITICAL \
                      --ignore-unfixed \
                      --exit-code 1 \
                      --format json -o trivy-report.json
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
                sshagent(credentials: ['app-server-deploy-ssh']) {
                    sh """
                        ssh -o StrictHostKeyChecking=accept-new deploy@${APP_HOST} \
                          "/opt/app/deploy-blue-green.sh ${env.IMAGE_REF}"
                    """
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
